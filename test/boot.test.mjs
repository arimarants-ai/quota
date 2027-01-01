// npx playwright@1.56 install --with-deps chromium   (once)
// node test/boot.test.mjs
//
// One rule, and every check here is a way of breaking it: whatever goes wrong, the app
// must never end up showing an empty page. It used to. render() ran only on the last
// line of load(), so a failed query alerted "JWT expired" and left nothing behind, and
// an installed app hits that far more than a browser tab does — it opens with a token
// that expired days ago, often before the phone has a connection.
//
// The page runs for real, against test/stub-supabase.js in place of the library.
import { createServer } from 'node:http';
import { cases as streakCases, casePage, runInPage } from './streak-cases.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync as readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', 'app');

let chromium;
try { ({ chromium } = await import('playwright')); }
catch { console.log('SKIP: boot tests need playwright (npx playwright install --with-deps chromium)'); process.exit(0); }

const STUB = await readFile(join(HERE, 'stub-supabase.js'), 'utf8');
const LIB = '**/vendor/**/supabase.js';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.webp': 'image/webp' };

// Playwright's request interception suppresses xhr.upload.onprogress, so an upload
// answered by route.fulfill() reports nothing and would prove nothing. Instead the stub's
// media function signs uploads to /r2put/ on this server, which answers them the way R2
// answers a presigned PUT, so the upload runs the whole way through a real XHR.
let base = '';
let uploadReply = { status: 200, body: '{}', hold: null };
let lastUpload = null;                  // the file bytes as they actually went over the wire
let lastPoster = null;                  // and the still that went up beside it
let lastPut = null;                     // the headers the clip's PUT carried
// The body is multipart; the file is the part between the blank line after its own
// headers and the boundary that follows. Anchored on the filename rather than on a
// content type, since proof is a clip or a picture and both come through here.
function filePart(buf, contentType) {
  const b = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!b) return null;
  const mark = Buffer.from(`--${b[1] || b[2]}`);
  const named = buf.indexOf(Buffer.from('filename="'));
  if (named < 0) return null;
  const start = buf.indexOf(Buffer.from('\r\n\r\n'), named);
  if (start < 0) return null;
  const end = buf.indexOf(mark, start);
  return buf.subarray(start + 4, end < 0 ? buf.length : end - 2);
}
// The app's own Content-Security-Policy, from app/vercel.json, on everything served here,
// so a screen that needs something the policy does not allow fails here rather than on the
// live site. The browser reports each violation to /csp-report; the run fails on any.
const CSP = JSON.parse(readSync(join(ROOT, 'vercel.json'), 'utf8')).headers
  .find(h => h.source === '/(.*)').headers.find(h => h.key === 'Content-Security-Policy').value
  // The stub's storage host stands in for the project's.
  .replaceAll('https://txvjakpeyfnzigtsvmja.supabase.co', '$& https://stub.invalid') + '; report-uri /csp-report';
const cspReports = [];
let backend = null;
const server = createServer(async (req, res) => {
  let p = req.url.split(/[?#]/)[0];
  // A Supabase to talk to, for the cases that run the real library (fakeSupabase).
  if (backend && /^\/(rest|auth|functions|realtime|storage)\/v1\//.test(p)) return backend(req, res, p);
  if (req.method === 'POST' && p === '/csp-report') {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => {
      try { const r = JSON.parse(Buffer.concat(parts).toString())['csp-report'] || {}; cspReports.push(`${r['violated-directive'] || r['effective-directive']} blocked ${r['blocked-uri']} on ${r['document-uri']}`); } catch {}
      res.writeHead(204); res.end();
    });
    return;
  }
  if (p === '/last-upload.mp4') {       // served back so the bytes can be decoded and checked
    res.writeHead(lastUpload ? 200 : 404, { 'content-type': 'video/mp4' });
    return res.end(lastUpload || '');
  }
  // A presigned PUT to R2: the body is the file itself, and the headers the URL was signed
  // for have to arrive with it.
  if (req.method === 'PUT' && p.startsWith('/r2put/')) {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', async () => {
      const got = Buffer.concat(parts);
      if (/\.(mp4|webm|mov)\.jpg$/i.test(p)) { lastPoster = {path: p, bytes: got, headers: req.headers}; res.writeHead(200); return res.end(); }
      lastUpload = got; lastPut = {path: p, headers: req.headers};
      if (uploadReply.drop) return res.destroy();
      if (uploadReply.hold) await uploadReply.hold;
      res.writeHead(uploadReply.status, { 'content-type': 'application/xml' });
      res.end(uploadReply.status < 300 ? '' : `<?xml version="1.0"?><Error><Code>Refused</Code><Message>${uploadReply.message || 'refused'}</Message></Error>`);
    });
    return;
  }
  if (req.method === 'POST' && p.startsWith('/storage/v1/object/')) {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', async () => {
      // A clip's still goes up right after it, to the clip's own path with .jpg on the end.
      // Kept apart, so lastUpload stays the clip that the checks below are about.
      const got = filePart(Buffer.concat(parts), req.headers['content-type']);
      if (/\.(mp4|webm|mov)\.jpg$/i.test(p)) { lastPoster = {path: p, bytes: got}; res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
      lastUpload = got;
      // A dropped connection, not an answer. Destroying the socket is what makes the
      // browser fire xhr.onerror, which is the only failure the outbox keeps a clip for.
      if (uploadReply.drop) return res.destroy();
      if (uploadReply.hold) await uploadReply.hold;
      res.writeHead(uploadReply.status, { 'content-type': 'application/json' });
      res.end(uploadReply.body);
    });
    return;
  }
  if (p === '/') p = '/index.html';
  try {
    let body = await readFile(join(ROOT, p));
    // The same code on shorter clocks, so a case can wait out a time limit.
    if (p === '/index.html' && req.url.includes('quick')) body = String(body).replace('const NET_MS = 20000;', 'const NET_MS = 1500;').replace('const SEND_MS = 25000', 'const SEND_MS = 3000');
    if (p === '/index.html' && req.url.includes('local')) body = String(body).replace(/const SUPABASE_URL = '[^']+'/, `const SUPABASE_URL = '${base}'`);
    res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream', 'content-security-policy': CSP });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, r));
base = `http://127.0.0.1:${server.address().port}`;
// A fake camera and microphone, so the in-app recorder can be driven for real: chromium
// synthesises a moving picture and a tone rather than needing hardware.
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});

// Playwright's own Chromium is the open-source build, and has no H.264 encoder or decoder
// at all. Google Chrome has both, and GitHub's runners come with it, so the cases about
// what a clip is turned into run there; anywhere without it they say they were skipped.
let chrome = null;
try { chrome = await chromium.launch({ channel: 'chrome' }); } catch { chrome = null; }
const FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
// What the bytes that reached the wire actually are, read by ffprobe rather than by a
// browser that may not be able to decode them.
function probeBytes(buf) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-probe-')), f = join(dir, 'clip.mp4');
  try {
    writeFileSync(f, buf);
    const r = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f], { encoding: 'utf8' });
    const j = JSON.parse(r.stdout || '{}');
    const v = (j.streams || []).find(x => x.codec_type === 'video'), a = (j.streams || []).find(x => x.codec_type === 'audio');
    const moov = buf.indexOf('moov'), mdat = buf.indexOf('mdat');
    return { v: v && `${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt}`, w: v && v.width, h: v && v.height, codec: v && v.codec_name,
      audio: a && a.codec_name, secs: +(j.format && j.format.duration || 0), faststart: moov > 0 && moov < mdat };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// A 1080p clip the way a phone hands one over: H.264 at camera bitrate with a tone on it.
function phoneClip() {
  const dir = mkdtempSync(join(tmpdir(), 'quota-clip-')), f = join(dir, 'clip.mp4');
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=7,noise=alls=30:allf=t',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7', '-c:v', 'libx264', '-b:v', '10M', '-c:a', 'aac', '-shortest', f]);
    return r.status === 0 ? readSync(f) : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// A long portrait clip the way a phone films one, in a format Playwright's own Chromium can
// play (it has no H.264): 70 seconds, 720x1280, a moving picture and a tone.
function longClip() {
  const dir = mkdtempSync(join(tmpdir(), 'quota-long-')), f = join(dir, 'clip.webm');
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '70', '-c:v', 'libvpx-vp9', '-b:v', '400k', '-deadline', 'realtime',
      '-cpu-used', '8', '-c:a', 'libopus', f]);
    return r.status === 0 ? readSync(f) : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok || !detail ? '' : `\n        ${detail}`}`);
  if (!ok) failed++;
};

// Every case gets a clean context: the app keeps its session in localStorage.
// With a mode, the stub is installed and the page is loaded ready to inspect. With null,
// the real library is used and the case navigates itself, so it can add routes first.
// SHARD=1/4 runs every fourth case, so four of these side by side cover the whole file.
// Nothing is skipped by it: CI runs it whole, and a local run starts all four.
const SHARD = /^(\d+)\/(\d+)$/.exec(process.env.SHARD || '');
let caseNo = 0;
async function withPage(mode, body, using = browser) {
  if (SHARD && caseNo++ % +SHARD[2] !== +SHARD[1] - 1) return;
  // One column, as on a phone: from 640 wide the feed is laid out in two, and the bar stands
  // at the side ("a foldable, open" below sets its own sizes). VIEW=1280x720 runs the lot wide.
  const [vw, vh] = (process.env.VIEW || '620x720').split('x').map(Number);
  const ctx = await using.newContext({ permissions: ['camera', 'microphone'], viewport: { width: vw, height: vh } });
  const page = await ctx.newPage();
  const alerts = [];
  page.on('dialog', d => { alerts.push(d.message()); d.dismiss(); });
  // The app asks in a dialog of its own (#ask) rather than the browser's alert and confirm.
  // Each one is handed to the same 'dialog' listeners as a browser one would be, and
  // dismissed the way withPage always dismissed them: an alert read, a confirm said no to.
  // A test that stands in its own window.confirm (to say yes) still gets to answer.
  await page.exposeFunction('__dialogShown', m => page.emit('dialog', { message: () => m, type: () => 'confirm', dismiss: async () => {}, accept: async () => {} }));
  await page.addInitScript(() => {
    const show = HTMLDialogElement.prototype.showModal, nativeConfirm = self.confirm;
    HTMLDialogElement.prototype.showModal = function () {
      show.call(this);
      if (this.id !== 'ask' || self.__realAsk) return;
      // What it says is its title and its text, as one line.
      const text = [...this.querySelectorAll('h2, p')].map(x => x.textContent).join(' '), asking = this.querySelectorAll('button').length > 1;
      if (self.__alerts) self.__alerts.push(text);
      self.__dialogShown(text);
      this.close(asking && self.confirm !== nativeConfirm && self.confirm(text) ? '1' : '');
    };
  });
  await page.addInitScript(() => {
    self.__btn = [];
    addEventListener('DOMContentLoaded', () => {
      new MutationObserver(() => {
        // What a post says it is doing: on the sheet's button, or, once Post is tapped and the
        // sheet has gone, on the bar the clip goes up behind.
        const b = document.querySelector('#sendbar:not([hidden]) b') || document.querySelector('#dlg button.primary');
        if (b && self.__btn.at(-1) !== b.textContent) self.__btn.push(b.textContent);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
  });
  await page.route('**fonts.googleapis.com**', r => r.abort());   // not reachable from CI either
  if (mode) {
    await page.route(LIB, r => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    // Which of Apple and Google are switched on is Supabase's answer, so it is the test's.
    await page.route('**/auth/v1/settings', r => r.fulfill({ json: { external: (mode && mode.providers) || {} } }));
    await page.addInitScript(m => { self.__MODE = m; }, mode);
    if (mode.initScript) await page.addInitScript({ content: mode.initScript });
    await page.goto(`${base}/?local`, { waitUntil: 'domcontentloaded' });
  }
  try { await body(page, alerts); } finally { await ctx.close(); }
}

const SIGNED_IN = { session: { user: { id: 'u1' } } };
// Posting is gated on having spun, so the cases that are about uploading use a group with
// no wheel on it rather than spinning one first every time.
const NO_WHEEL = { ...SIGNED_IN, wheel: false };
const settle = p => p.waitForTimeout(700);
// Press and keep pressing, the way a finger opens the menu on a comment or a message.
async function hold(page, loc) {
  const b = await loc.boundingBox();
  await page.mouse.move(b.x + 12, b.y + b.height / 2);
  await page.mouse.down(); await page.waitForTimeout(600); await page.mouse.up();
  await page.waitForTimeout(200);
}

// The session read never coming back is the one that showed nothing at all: no alert to
// dismiss, no screen, no way to tell whether it was working.
await withPage({ hang: true }, async (page, alerts) => {
  await settle(page);
  check('a session read that never returns still shows a screen', (await page.innerHTML('#app')).includes('splash'));
  check('  and does not open a modal over it', alerts.length === 0, alerts.join(' | '));
});

// The exact bug that was reported: expired token, refresh cannot save it.
await withPage({ ...SIGNED_IN, queryError: 'JWT expired', refreshOk: false }, async (page, alerts) => {
  await settle(page);
  const html = await page.innerHTML('#app');
  check('an expired token that cannot be refreshed lands on sign-in', html.includes('auth'), `#app was ${html.length} chars`);
  check('  and never leaves a blank page', html.trim().length > 50);
  check('  and does not alert "JWT expired" first', alerts.length === 0, alerts.join(' | '));
});

// The same token, when a refresh does save it: the app should recover on its own.
await withPage({ ...SIGNED_IN, queryError: 'JWT expired', refreshOk: true }, async (page, alerts) => {
  await settle(page);
  check('an expired token that refreshes recovers into the app', await page.isVisible('#bar'));
  check('  with no error banner left behind', await page.isHidden('#err'),
    await page.isHidden('#err') ? '' : await page.locator('#err').innerText());
  check('  and no modal', alerts.length === 0, alerts.join(' | '));
});

// Anything that is not an auth problem: say so, offer a way out, keep the app on screen.
await withPage({ ...SIGNED_IN, queryError: 'network is down' }, async (page, alerts) => {
  await settle(page);
  check('a failed load explains itself in the banner, in plain words', /couldn't load/i.test(await page.innerText('#err'))
    && !(await page.innerText('#err')).includes('network is down'), await page.innerText('#err'));
  check('  with a retry', await page.isVisible('#err button'));
  check('  and no modal', alerts.length === 0, alerts.join(' | '));
  // There was no way to put this bar away at all. A load that keeps failing shows it
  // again on every attempt, so "it never goes away" was the literal truth.
  check('  and a way to put it away', await page.isVisible('#err .dis'));
  await page.locator('#err .dis').click();
  await page.waitForTimeout(150);
  check('    which puts it away', await page.isHidden('#err'));
});

// The bar carries two different things. A load that failed has a Retry on it and the app
// is showing stale data until that is pressed, so it stays. A report of something that has
// already happened has nothing to press, and one that repeats used to mean a bar parked
// over a working app for the rest of the session.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { self.__softMs = SOFT_MS; showErr('Something went wrong: boom', 'stack', true); });
  await page.waitForTimeout(150);
  check('a fault with nothing to retry still says so', await page.isVisible('#err')
    && /boom/.test(await page.innerText('#err')));
  check('  but offers no Retry, because there is nothing to retry',
    await page.isHidden('#err .rty'));
  check('    and goes on its own rather than staying for the session',
    await page.evaluate(() => self.__softMs) <= 10000 && await page.evaluate(() => self.__softMs) > 0,
    String(await page.evaluate(() => self.__softMs)));
  await page.evaluate(() => hideErr());

  // A clip swapped out while it was starting, and a browser that will not start one
  // unprompted, both reject. Neither is a fault anybody can act on.
  const quiet = await page.evaluate(() => {
    const ab = new Error('The play() request was interrupted'); ab.name = 'AbortError';
    const na = new Error('play() failed'); na.name = 'NotAllowedError';
    return [noise(ab), noise(na), noise(undefined), noise(new Error('a real one'))];
  });
  check('  the noise a player makes is not put on the bar',
    quiet[0] && quiet[1] && quiet[2] && !quiet[3], JSON.stringify(quiet));
  check('    and the bar is still hidden after all that', await page.isHidden('#err'));
});

// No session at all: the sign-in screen, and not the splash it started on.
await withPage({ session: null }, async page => {
  await settle(page);
  const html = await page.innerHTML('#app');
  check('no session goes to the sign-in screen', html.includes('auth') && !html.includes('splash'));
});

// Resuming an installed app fires visibilitychange constantly; each one used to refetch
// every table in the database.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const before = await page.evaluate(() => self.__calls.loads);
  for (let i = 0; i < 5; i++) {
    await page.evaluate(() => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }
    });
  }
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => self.__calls.loads);
  check('resuming repeatedly does not refetch every time', after === before, `${before} -> ${after} loads`);
});

// The caption sits under the clip with the username in front of it, the way every feed
// writes one, and the clip carries nothing but the clip, the badge and the player.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const cap = page.locator('.post .cap').first();
  check('a post shows its caption', await cap.isVisible() && (await cap.innerText()).includes('fifty in the bag'));
  check('  under the clip, not over it', await page.evaluate(() => {
    const c = document.querySelector('.post .cap'), r = document.querySelector('.post .reel');
    return c.getBoundingClientRect().top >= r.getBoundingClientRect().bottom - 1;
  }));
  check('  with the username in front of it', /^ari/.test((await cap.innerText()).trim()), await cap.innerText());
  // The player is the clip and a pause. Nothing native, nothing that says Safari.
  const v = page.locator('.post video').first();
  check('the clip has no native controls', await v.evaluate(el => !el.controls));
  check('  and one glyph over it', await page.locator('.post .reel .play').first().count() === 1);
  check('  and a line for time rather than numbers', await page.locator('.post .reel .prg').first().count() === 1
    && !/\d:\d\d/.test(await page.locator('.post .reel').first().innerText()));
  await page.evaluate(() => clipState(document.querySelector('.post video'), 'play'));
  check('  playing hides the glyph', await page.locator('.post .reel').first().evaluate(r => r.classList.contains('playing')
    && getComputedStyle(r.querySelector('.play i')).opacity !== '1' || r.classList.contains('flash')));
  await page.evaluate(() => clipState(document.querySelector('.post video'), 'pause'));
  check('  and pausing brings it straight back', await page.locator('.post .reel').first().evaluate(r => !r.classList.contains('playing')));
  check('  the sound toggle is a speaker, not a menu', await page.locator('.post .reel .sound').first().count() === 1);
});

// Getting around inside a clip: hold an edge for double speed, drag the line to skip,
// choose a speed, step a frame. Against a real clip recorded in the page, because none of
// it means anything on a video element with nothing to decode.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const ready = await page.evaluate(async () => {
    const v = [...document.querySelectorAll('.reel video.proof')].find(x => x.getBoundingClientRect().width > 0);
    if (!v || typeof MediaRecorder === 'undefined') return false;
    v.closest('.reel').dataset.probe = '1';
    const c = document.createElement('canvas'); c.width = 160; c.height = 200; const g = c.getContext('2d');
    const rec = new MediaRecorder(c.captureStream(30), {mimeType: 'video/webm'}), parts = [];
    rec.ondataavailable = e => parts.push(e.data);
    let raf; const draw = () => { g.fillStyle = `hsl(${performance.now() % 360},60%,40%)`; g.fillRect(0, 0, 160, 200); raf = requestAnimationFrame(draw); };
    draw(); rec.start(); await new Promise(r => setTimeout(r, 6000)); rec.stop(); await new Promise(r => rec.onstop = r); cancelAnimationFrame(raf);
    const url = URL.createObjectURL(new Blob(parts, {type: 'video/webm'}));
    v.dataset.src = url; v.src = url; v.muted = true;
    await new Promise(r => v.addEventListener('loadedmetadata', r, {once: true}));
    // Recorded webm has no duration until it has been read to the end.
    if (!isFinite(v.duration)) { v.currentTime = 1e9; await new Promise(r => v.addEventListener('durationchange', r, {once: true})); v.currentTime = 0; }
    v.scrollIntoView({block: 'center'});
    // The tab bar is docked to the bottom edge, so a clip as tall as the window has its
    // line under the bar. Scrolled up clear of it, the way a person would to reach it.
    const over = v.getBoundingClientRect().bottom - $('#bar').getBoundingClientRect().top + 8;
    if (over > 0) scrollBy(0, over);
    return isFinite(v.duration) && v.duration > 3;
  });
  check('a real clip to try the controls on', ready);
  if (ready) {
    const R = '.reel[data-probe]';
    const box = await page.locator(`${R} video.proof`).boundingBox();
    const st = () => page.evaluate(R => { const v = document.querySelector(R + ' video.proof'); return {paused: v.paused, rate: v.playbackRate, at: v.currentTime / v.duration}; }, R);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(300);
    await page.mouse.move(box.x + box.width * .9, box.y + box.height / 2); await page.mouse.down(); await page.waitForTimeout(500);
    const held = await st();
    check('  holding the edge of a playing clip runs it at double speed', held.rate === 2 && !held.paused, JSON.stringify(held));
    check('    and says so over it', /2×/.test(await page.locator(`${R} .hud.on`).innerText()));
    await page.mouse.up(); await page.waitForTimeout(400);
    const after = await st();
    check('    letting go puts the speed back without pausing it', after.rate === 1 && !after.paused, JSON.stringify(after));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.waitForTimeout(500);
    check('  a hold in the middle is not a speed-up', (await st()).rate === 1);
    await page.mouse.up(); await page.waitForTimeout(300);
    // Letting go in the middle is a tap there, which is pause; start it again for the drag.
    if ((await st()).paused) { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await page.waitForTimeout(300); }

    const bar = await page.locator(`${R} .prg`).boundingBox();
    await page.mouse.move(bar.x + bar.width * .1, bar.y + bar.height - 4); await page.mouse.down();
    await page.mouse.move(bar.x + bar.width * .7, bar.y + bar.height - 4, {steps: 6}); await page.waitForTimeout(200);
    const mid = await st();
    check('  dragging the line skims to where the finger is', Math.abs(mid.at - .7) < .05 && mid.paused, JSON.stringify(mid));
    check('    showing the time while it does', /^\d:\d\d \/ \d:\d\d$/.test(await page.locator(`${R} .hud.on`).innerText()));
    await page.mouse.up(); await page.waitForTimeout(300);
    check('    and it plays on from there', !(await st()).paused);

    await page.locator(`${R} .spd`).click(); await page.waitForTimeout(150);
    await page.locator(`${R} .spdm .rates button`, {hasText: /^0\.5×$/}).click(); await page.waitForTimeout(200);
    check('  a speed can be chosen', (await st()).rate === .5 && (await page.locator(`${R} .spd`).innerText()) === '0.5×');
    await page.mouse.move(box.x + box.width * .1, box.y + box.height / 2); await page.mouse.down(); await page.waitForTimeout(500);
    const h2 = (await st()).rate;
    await page.mouse.up(); await page.waitForTimeout(300);
    check('    and holding from there still doubles, then goes back to it', h2 === 2 && (await st()).rate === .5);

    await page.locator(`${R} .spd`).click(); await page.waitForTimeout(150);
    const t0 = await page.evaluate(R => document.querySelector(R + ' video.proof').currentTime, R);
    await page.locator(`${R} .spdm .step button`).nth(1).click(); await page.waitForTimeout(200);
    const t1 = await page.evaluate(R => document.querySelector(R + ' video.proof').currentTime, R);
    await page.locator(`${R} .spdm .step button`).nth(0).click(); await page.waitForTimeout(200);
    const t2 = await page.evaluate(R => document.querySelector(R + ' video.proof').currentTime, R);
    check('  a frame can be stepped forward and back, stopped', (await st()).paused && Math.abs(t1 - t2 - 1 / 30) < .005,
      `${t0.toFixed(3)} ${t1.toFixed(3)} ${t2.toFixed(3)}`);
    await page.mouse.click(5, 5); await page.waitForTimeout(150);
    check('  tapping elsewhere puts the speed menu away', await page.locator('.spdm').count() === 0);
  }
});

// Every sheet can be put away without its Cancel: a tap on the dark part above it, or its
// handle dragged down. The post form included, which used to stay put because it had a form
// in it. Not while it is saving, and not from a tap that only landed on the sheet's edge.
await withPage(NO_WHEEL, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const isOpen = () => page.evaluate(() => $('#dlg').open);
  const post = async () => { await page.evaluate(() => submitDlg(S.groups[0].id)); await page.waitForTimeout(450); };
  const top = () => page.evaluate(() => $('#dlg').getBoundingClientRect().top);
  await post();
  check('the post sheet has a handle to hold', await page.locator('#dlg .grab').count() === 1);
  const t = await top();
  await page.mouse.click(10, t + 60); await page.waitForTimeout(350);
  check('  a tap on the sheet itself, by its edge, leaves it open', await isOpen());
  await page.mouse.click(195, t / 2); await page.waitForTimeout(350);
  check('  a tap above it puts it away, form and all', !(await isOpen()));

  await post();
  const g = await page.locator('#dlg .grab').boundingBox(), gx = g.x + g.width / 2, gy = g.y + g.height / 2;
  await page.mouse.move(gx, gy); await page.mouse.down();
  for (let i = 1; i <= 5; i++) { await page.mouse.move(gx, gy + i * 6); await page.waitForTimeout(40); }
  await page.waitForTimeout(120);
  check('  the sheet follows the handle down', /translateY\(30px\)/.test(await page.evaluate(() => $('#dlg').style.transform)));
  await page.mouse.up(); await page.waitForTimeout(400);
  check('    and a short drag lets it settle back', await isOpen() && !(await page.evaluate(() => $('#dlg').style.transform)));
  await page.mouse.move(gx, gy); await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(gx, gy + i * 22); await page.waitForTimeout(16); }
  await page.mouse.up(); await page.waitForTimeout(400);
  check('    and a long one puts it away', !(await isOpen()));

  await post();
  await page.evaluate(() => working($('#dlg form'), 'Posting…'));
  await page.mouse.click(195, (await top()) / 2); await page.waitForTimeout(350);
  check('  not while it is saving', await isOpen());
  await page.evaluate(() => { $('#dlg form').querySelectorAll('button').forEach(b => b.disabled = false); dlg(); });
  await page.waitForTimeout(350);

  await post();
  const box = await page.locator('#dlg input').first().boundingBox();
  await page.mouse.move(box.x + 10, box.y + 5); await page.mouse.down(); await page.mouse.move(195, 10, { steps: 4 }); await page.mouse.up();
  await page.waitForTimeout(350);
  check('  nor when a press began inside it and was let go above', await isOpen());
  await page.evaluate(() => dlg()); await page.waitForTimeout(350);

  await page.evaluate(() => postMenu(S.posts.find(p => p.userId === 'u1').id)); await page.waitForTimeout(350);
  await page.mouse.click(195, (await top()) / 2); await page.waitForTimeout(350);
  check('a menu sheet goes the same way', !(await isOpen()));
});

// A post with no caption simply has no caption line.
await withPage({ ...SIGNED_IN, noCaption: true }, async page => {
  await settle(page);
  check('a post without a caption still renders', await page.locator('.reel').count() >= 1);
  check('  but with no empty caption line', await page.locator('.post .cap').count() === 0);
});

// Uploading a phone video is the longest thing the app does, and supabase-js sends it
// through fetch, which reports nothing at all. A motionless "Uploading…" is how a slow
// connection and a stuck one look identical.
// There is no file input on the form any more: proof comes back from the camera or it does
// not come at all. So a test hands one over the way a person can — tap Record, take the
// way through to the phone's own camera, and give the chooser it opens whatever it was
// going to give. (Quota's camera recording for real is its own case, further down.)
async function giveTake(page, file) {
  await page.locator('#dlg #recbtn').click();
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles(file);
  await page.waitForTimeout(150);
}
// The Post screen on its own, with no take on it yet: what + used to open. Most cases here
// are about the screen, not about how you got to it; the ones about + itself use the real
// thing (submitProof, and the camera-first cases further down).
async function openForm(page) {
  await page.evaluate(() => submitDlg((postTarget() || {}).id));
  await page.waitForTimeout(120);
}
// The way a person posts: + opens the camera, the shot comes back, and the Post screen is
// what it lands on, with how many already filled in.
async function submitProof(page) {
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(4 * 1048576, 7) });
  await page.waitForFunction(() => $('#dlg').open && !!document.querySelector('#dlg input[name=amount]'), null, { timeout: 4000 }).catch(() => {});
  await page.locator('#dlg input[name=amount]').fill('20');
  await page.locator('#dlg button.primary').click();
}
const labels = page => page.evaluate(() => self.__btn);

// One video to every group with the same thing in its quota, whatever each one asks for:
// the same video, amount and caption, posted to each, under each group's own name for it.
const MULTI = { ...NO_WHEEL, extraGroups: [
  { id: 2, name: 'Push Club', quotas: [{ metric: 'Push-ups', target: 100 }] },
  { id: 3, name: 'Readers', quotas: [{ metric: 'pages', target: 20 }] },
  { id: 4, name: 'Strong', quotas: [{ metric: 'pages', target: 5 }, { metric: 'pushup', target: 25 }] }] };
await withPage(MULTI, async page => {
  await settle(page);
  await page.evaluate(() => submitDlg(1));
  await page.waitForTimeout(200);
  const offered = await page.locator('#gplist input[name=also]').evaluateAll(xs => xs.map(x => ({id: +x.value, on: x.checked})));
  check('posting offers your other groups with the same thing in their quota', offered.map(x => x.id).join() === '2,4', JSON.stringify(offered));
  check('  however each one spells it, and not the ones without it', !offered.some(x => x.id === 3));
  check('  none of them ticked until you tick them', offered.every(x => !x.on));
  await page.locator('#dlg .gpill').click();          // the list is under the pill
  const said = await page.locator('#gplist').innerText();
  check('  each saying what it asks for', /Push Club/.test(said) && /100 Push-ups a day/.test(said) && /25 pushup a day/.test(said), said);
  await page.locator('#gplist input[value="2"]').check();
  await page.locator('#gplist input[value="4"]').check();
  await page.locator('#dlg h2').click();             // anywhere else puts the list away
  await page.locator('#dlg input[name=amount]').fill('25');
  await page.locator('#dlg textarea[name=caption]').fill('two for one');
  await page.locator('#dlg details.pmore summary').click();   // the profile tick is under More
  await page.locator('#dlg input[name=onprofile]').check();
  await giveTake(page, { name: 'm.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048, 3) });
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => self.__posts.length >= 3, null, {timeout: 8000}).catch(() => {});
  await page.waitForTimeout(300);
  const sent = await page.evaluate(() => self.__posts.slice(-3));
  check('  one post in each group', sent.map(p => p.group_id).join() === '1,2,4', JSON.stringify(sent));
  check('    the same amount and caption in all of them', sent.every(p => p.amount === 25 && p.caption === 'two for one'), JSON.stringify(sent));
  check('    each under that group\'s own name for it', sent.map(p => p.metric).join() === 'pushups,Push-ups,pushup', JSON.stringify(sent.map(p => p.metric)));
  check('    each its own upload, where only that group can watch it',
    sent.every(p => String(p.video_path).startsWith(`${p.group_id}/`)) && new Set(sent.map(p => p.video_path)).size === 3, JSON.stringify(sent.map(p => p.video_path)));
  check('    and on the profile once, not three times', sent.map(p => !!p.on_profile).join() === 'true,false,false', JSON.stringify(sent.map(p => p.on_profile)));
});
// Which group a post is in stands out on its own, not tucked after the time.
await withPage(MULTI, async page => {
  await settle(page);
  const t = await page.evaluate(() => { const p = document.querySelector('.post'), g = p && p.querySelector('.head .gtag'), w = p.querySelector('.head .when');
    const cs = g && getComputedStyle(g);
    return {name: g && g.innerText, when: w.innerText, size: cs && parseFloat(cs.fontSize), weight: cs && +cs.fontWeight,
      upper: cs && cs.textTransform, color: cs && cs.color, bg: cs && cs.backgroundColor, icon: !!(g && g.querySelector('svg'))}; });
  check('a post in the feed names its group in a label of its own', !!t.name && /mornings/i.test(t.name) && t.icon, JSON.stringify(t));
  check('  not after the time any more', !/Mornings/.test(t.when), t.when);
  check('  bold, capitals, on a background, not green', t.weight >= 600 && t.upper === 'uppercase' && t.bg !== 'rgba(0, 0, 0, 0)' && !/47, 211, 111/.test(t.color), JSON.stringify(t));
  await page.locator('.post .head .gtag').first().click();
  await page.waitForTimeout(400);
  check('  and tapping it opens the group', await page.evaluate(() => S.open === 1));
});
// Changing what is being posted changes which groups are offered.
await withPage({ ...MULTI, extraGroups: [...MULTI.extraGroups, { id: 5, name: 'Two things', quotas: [{ metric: 'pushups', target: 10 }, { metric: 'squats', target: 10 }] }] }, async page => {
  await settle(page);
  await page.evaluate(() => submitDlg(5));
  await page.waitForTimeout(200);
  const ids = () => page.locator('#gplist input[name=also]').evaluateAll(xs => xs.map(x => +x.value).join());
  check('the groups offered follow what is being posted', await ids() === '1,2,4', await ids());
  await page.locator('#dlg select[name=metric]').selectOption('squats');
  check('  and change when it changes', await ids() === '', await ids());
});

await withPage(NO_WHEEL, async page => {
  await settle(page);
  let release;
  uploadReply = { status: 200, body: '{}', hold: new Promise(r => { release = r; }) };
  await submitProof(page);
  await page.waitForFunction(() => self.__btn.some(t => /Uploading… \d+%/.test(t)), null, { timeout: 5000 }).catch(() => {});
  const seen = await labels(page);
  // dlg() closes the dialog but leaves its markup in place, so ask whether it is open.
  check('tapping Post puts the sheet away at once, and the clip goes up behind it',
    !(await page.locator('#dlg').evaluate(d => d.open)) && await page.locator('#sendbar:not([hidden])').count() === 1);
  check('  with a bar that reports a percentage', seen.some(t => /Uploading… \d+%/.test(t)), seen.join(' -> '));
  check('  and fills', await page.locator('#sendbar i').evaluate(el => parseFloat(el.style.getPropertyValue('--w'))) > 2);
  check('  and counts MB sent', /of 4\.0 MB/.test(await page.locator('#sendbar b').textContent()),
    await page.locator('#sendbar b').textContent());
  release();
  await page.waitForTimeout(700);
  check('  then posts and the bar goes', (await labels(page)).includes('Posting…') && await page.locator('#sendbar:not([hidden])').count() === 0,
    (await labels(page)).join(' -> '));
});

// The day's lock. Nothing of today's is readable until something of your own is in, and
// the point of checking the DOM for the URL rather than just the blur is that a blur over
// a signed URL sitting in an attribute is not a lock at all.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  const html = await page.innerHTML('#app');
  const signed = () => page.evaluate(() => !!(S.posts.find(p => p.id === 300) || {}).url);
  check('today is locked until you have posted', html.includes('Post yours to unlock'), 'no lock on the feed');
  check("  and the locked clip was never signed at all", !await signed(),
    'a signed URL for a locked post reached the client');
  check('  and it has no player to point at one', await page.locator('[data-post="300"] .proof').count() === 0);
  check('  and the caption does not leak past it', !html.includes('up before you'));
  check('  while yesterday stays open', await page.locator('.reel .proof[data-src]').count() > 0,
    'history was locked too');
  await submitProof(page);
  await page.waitForFunction(() => !$('#app').innerHTML.includes('Post yours to unlock'), null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('  and posting unlocks it with no reload',
    !(await page.innerHTML('#app')).includes('Post yours to unlock'), 'still locked after posting');
  check('    with the clip signed at last', await signed(), 'unlocked but never signed');
});

// A rejected upload has to say why, in plain words, not fail silently. R2 never sees a file
// over the limit: the media function will not sign one, and says so in its own words.
await withPage({ ...NO_WHEEL, signTooBig: true }, async (page, alerts) => {
  await settle(page);
  await submitProof(page);
  await page.waitForFunction(() => document.querySelector('#sendbar').hidden, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('a rejected upload says why in plain words', alerts.some(a => /too big to upload/.test(a)) && !alerts.some(a => /^too big$/.test(a)), alerts.join(' | '));
  check('  and the progress bar is cleared away', await page.locator('#sendbar').isHidden());
  // A file that will never be accepted is not kept waiting to try again.
  check('  and is not left waiting to send', await page.evaluate(() => outbox.length) === 0);
});
uploadReply = { status: 200, body: '{}', hold: null };

// The real reason posting felt slow: the camera's own file went up untouched. A minute of
// 1080p is about 65 MB by Apple's figures, so the app now re-encodes to 720p first. This
// records an actual 1080p clip, posts it through the dialog, and checks the bytes that
// reached the wire — not just that a function returned something.
// A clip the browser can actually decode, so a case about what the feed does with its
// videos is not really a case about a URL that was never a video.
async function realClip(page) {
  return page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 160, height: 200 });
    const g = c.getContext('2d');
    const rec = new MediaRecorder(c.captureStream(15), { mimeType: mp4Type() || 'video/webm' });
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.start();
    const iv = setInterval(() => { g.fillStyle = `hsl(${Date.now() % 360},70%,50%)`; g.fillRect(0, 0, 160, 200); }, 60);
    await new Promise(r => setTimeout(r, 900));
    clearInterval(iv);
    rec.stop();
    await new Promise(r => { rec.onstop = r; });
    return URL.createObjectURL(new Blob(chunks, { type: rec.mimeType.split(';')[0] }));
  });
}

async function record1080p(page) {
  return page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 });
    const g = c.getContext('2d');
    const stream = c.captureStream(30);
    const ac = new AudioContext(), dest = ac.createMediaStreamDestination();
    const osc = ac.createOscillator(); osc.frequency.value = 440; osc.connect(dest); osc.start();
    dest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
    const rec = new MediaRecorder(stream, { mimeType: 'video/mp4', videoBitsPerSecond: 16e6 });
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.start();
    // Noise, so the encoder actually has to spend the bits a real camera would.
    const iv = setInterval(() => {
      const img = g.createImageData(1920, 1080);
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = Math.random() * 255; img.data[i + 1] = Math.random() * 255;
        img.data[i + 2] = Math.random() * 255; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
    }, 100);
    await new Promise(r => setTimeout(r, 7000));
    clearInterval(iv);
    rec.stop();
    await new Promise(r => { rec.onstop = r; });
    osc.stop(); ac.close();
    const blob = new Blob(chunks, { type: 'video/mp4' });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
}

// A clip goes up as what every phone plays: H.264 and AAC in an MP4, 720 on its short side,
// index at the front. Checked on the bytes that reached the wire, not on a return value.
const phone = FFMPEG ? phoneClip() : null;
if (chrome && phone) {
  await withPage(NO_WHEEL, async (page, alerts) => {
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.text().slice(0, 300)); });
    await settle(page);
    lastUpload = null; lastPoster = null;
    uploadReply = { status: 200, body: '{}', hold: null };
    await openForm(page);
    await page.locator('#dlg input[name=amount]').fill('20');
    await giveTake(page, { name: 'clip.mp4', mimeType: 'video/mp4', buffer: phone });
    // The take is checked (its length read) before it is accepted, which for a big clip takes
    // longer than giveTake waits. Post before then and the form says to record one first.
    await page.waitForFunction(() => typeof recorded !== 'undefined' && recorded && recorded.size > 0, null, { timeout: 15000 }).catch(() => {});
    await page.locator('#dlg button.primary').click();
    await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 90000 }).catch(() => {});
    const seen = await labels(page);
    // What the page was holding and saying, so a failure here says why rather than only that.
    const why = JSON.stringify({ alerts, errs: errs.slice(0, 8), took: await page.evaluate(() => typeof recorded !== 'undefined' && recorded ? { size: recorded.size, type: recorded.type } : null),
      webcodecs: await page.evaluate(async () => !!(self.VideoEncoder && (await VideoEncoder.isConfigSupported({ codec: 'avc1.42001f', width: 1280, height: 720 })).supported)) });
    check('a clip is converted before it goes, and says so with a percentage', seen.some(t => /Compressing… \d+%/.test(t)), `${seen.join(' -> ')} ${why}`);
    check('  the upload carried the converted file, far smaller', lastUpload && lastUpload.length < phone.length / 2,
      `sent ${lastUpload ? (lastUpload.length / 1048576).toFixed(2) : 'nothing'} MB of ${(phone.length / 1048576).toFixed(1)} MB`);
    if (lastUpload) console.log(`        ${(phone.length / 1048576).toFixed(1)} MB in, ${(lastUpload.length / 1048576).toFixed(2)} MB out (${(phone.length / lastUpload.length).toFixed(1)}x smaller)`);
    const got = lastUpload ? probeBytes(lastUpload) : {};
    check('  as H.264 at 720p', got.codec === 'h264' && got.w === 1280 && got.h === 720, JSON.stringify(got));
    check('  with its sound, as AAC', got.audio === 'aac', JSON.stringify(got));
    check('  the full length', Math.abs(got.secs - 7) < 0.5, JSON.stringify(got));
    check('  and the index at the front, so it starts when tapped', got.faststart === true, JSON.stringify(got));
    check('  a still of it goes up beside it, as a real JPEG',
      lastPoster && /\.mp4\.jpg$/.test(lastPoster.path) && lastPoster.bytes && lastPoster.bytes.length > 500
      && lastPoster.bytes[0] === 0xff && lastPoster.bytes[1] === 0xd8,
      lastPoster ? `${lastPoster.path} ${lastPoster.bytes && lastPoster.bytes.length} bytes` : 'none');
  }, chrome);
} else console.log(`  skip  converting a clip to H.264 (needs Google Chrome${FFMPEG ? '' : ' and ffmpeg'}; CI has both)`);

// A browser that cannot encode H.264 — Playwright's own Chromium is one — sends the clip as
// it was rather than holding the post up.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const clip = phone || Buffer.from(await record1080p(page));
  lastUpload = null;
  await openForm(page);
  await page.locator('#dlg input[name=amount]').fill('20');
  await giveTake(page, { name: 'clip.mp4', mimeType: 'video/mp4', buffer: clip });
  await page.waitForFunction(() => typeof recorded !== 'undefined' && recorded && recorded.size > 0, null, { timeout: 15000 }).catch(() => {});
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 60000 }).catch(() => {});
  const can = await page.evaluate(async () => !!(self.VideoEncoder && (await VideoEncoder.isConfigSupported({ codec: 'avc1.42001f', width: 1280, height: 720 })).supported));
  check(can ? 'a browser that can encode H.264 converts (checked in the case above)' : 'a browser with no H.264 encoder sends the original, untouched',
    can || (lastUpload && lastUpload.equals(clip)), `sent ${lastUpload && lastUpload.length} of ${clip.length}`);
});

// A clip that is not loaded shows its still, not a black box: there is a limit on how many
// a phone keeps loaded, and every clip past it used to be black until it was played.
await withPage({ ...SIGNED_IN, posters: true }, async page => {
  await settle(page);
  const shown = await page.evaluate(() => {
    const v = document.querySelector('#app .post video.proof');
    if (!v) return null;
    const had = v.getAttribute('poster');
    releaseClip(v);
    return {had, after: v.getAttribute('poster'), src: v.getAttribute('src')};
  });
  check('a clip carries its still, and keeps it once its source is let go',
    shown && /^data:image/.test(shown.had || '') && shown.after === shown.had && !shown.src, JSON.stringify(shown));
  // A clip already on screen keeps its element across a redraw, and its still has to move
  // to the new link with it: a still first drawn from the copy kept on the phone has a link
  // that ran out, and the fresh load's link is the only one that works.
  const moved = await page.evaluate(() => {
    const v = document.querySelector('#app .post video.proof'), id = +v.closest('.post').dataset.post;
    const fresh = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=#fresh';
    S.posts.find(p => p.id === id).poster = fresh;
    render(); watchClips();
    const w = document.querySelector(`#app .post[data-post="${id}"] video.proof`);
    return {same: w === v, data: w.dataset.poster === fresh, attr: w.getAttribute('poster') === fresh};
  });
  check('  and a redraw with a newly signed still moves the clip on screen to it', moved.same && moved.data && moved.attr, JSON.stringify(moved));
});
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('  and a clip posted before stills existed has no poster on it at all, rather than a broken one',
    await page.locator('#app .post video.proof').count() > 0 && await page.locator('#app .post video.proof[poster]').count() === 0);
});

// ---- proof on R2
// A page of proof is signed in one call to the media function, stills and all, and not one
// byte of a clip is fetched until somebody taps it: the still is what the feed shows.
await withPage({ ...SIGNED_IN, r2: true, posters: true }, async page => {
  await settle(page);
  const r2signs = await page.evaluate(() => self.__r2signs || 0);
  check('proof on R2 is signed by the media function, one call for the page', r2signs === 1, `${r2signs} calls`);
  check('  and not by the Supabase bucket', await page.evaluate(() => !(self.__resigned)));
  const v = page.locator('#app .post video.proof').first();
  check('  a clip shows its still', /^data:image/.test(await v.getAttribute('poster') || ''), await v.getAttribute('poster'));
  check('  and holds no source until it is tapped',
    await page.locator('#app .post video.proof[src]').count() === 0 && await v.getAttribute('preload') === 'none');
  await v.click();
  await page.waitForTimeout(300);
  check('  tapping it gives it its source', (await v.getAttribute('src') || '').startsWith('data:video'), await v.getAttribute('src'));
  // Deleting your own post takes its file and its still off R2, through the function.
  const path = await page.evaluate(() => S.posts.find(p => p.userId === 'u1' && !isPhoto(p)).path);
  await page.evaluate(id => { window.confirm = () => true; return delPost(id); }, await page.evaluate(() => S.posts.find(p => p.userId === 'u1' && !isPhoto(p)).id));
  const gone = await page.evaluate(() => self.__r2removed || []);
  check('deleting a post on R2 removes the clip and its still there', gone.includes(path) && gone.includes(`${path}.jpg`), gone.join(', '));
  check('  and asks the Supabase bucket for nothing', !(await page.evaluate(() => self.__removed || [])).includes(path));
});

// Posting puts the file on R2 with exactly the headers it was signed for, its still beside
// it, and a row that says where it went.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  lastPut = null; lastPoster = null;
  uploadReply = { status: 200, body: '{}', hold: null };
  await submitProof(page);
  await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 20000 }).catch(() => {});
  const signed = await page.evaluate(() => (self.__signedUploads || []).at(-1));
  const row = await page.evaluate(() => self.__posts.at(-1));
  check('a post is uploaded to a URL the media function signed for this group',
    signed && signed.group_id === 1 && lastPut && lastPut.path === `/r2put/${signed.key}`, JSON.stringify({ signed, put: lastPut && lastPut.path }));
  check('  carrying the long cache header and the type it was signed with',
    lastPut && lastPut.headers['cache-control'] === 'private, max-age=31536000, immutable' && lastPut.headers['content-type'] === signed.contentType,
    JSON.stringify(lastPut && lastPut.headers));
  check('  at exactly the size that was signed', lastPut && +lastPut.headers['content-length'] === signed.size && lastUpload.length === signed.size);
  check('  and the row points at it, on R2', row && row.video_path === signed.key && row.video_store === 'r2', JSON.stringify(row));
  check('  and nothing went to the Supabase bucket', !(await page.evaluate(() => (self.__uploads || []).some(u => u.bucket === 'proof'))));
});

// ---- extra photos and videos on a post (v70)
// A post with extras is a row that swipes: the live take first, the amount held over the
// whole row, a count and dots that follow the slide in view. One without is drawn as before.
await withPage({ ...SIGNED_IN, r2: true, posters: true, extrasPost: true }, async page => {
  await settle(page);
  const card = page.locator('#app .post[data-post="1"]');
  check('a post with extras is a row that swipes', await card.locator('.car .track > .reel').count() === 3);
  check('  the live take first', await card.locator('.car .track > .reel').first().locator('video.proof:not([data-x])').count() === 1);
  check('  with a count and dots', (await card.locator('.carn').innerText()) === '1/3' && await card.locator('.cdots i').count() === 3);
  check('  and the amount held over the whole row', await card.locator('.car > .badge').count() === 1);
  check('  every extra is signed with the page', await page.evaluate(() => S.posts.find(x => x.id === 1).extras.every(e => e.url)));
  await card.locator('.car .track').evaluate(t => { t.scrollLeft = t.scrollWidth; t.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(200);
  check('  swiping along moves the count and the dots', (await card.locator('.carn').innerText()) === '3/3'
    && await card.locator('.cdots i.on').evaluate(d => [...d.parentNode.children].indexOf(d)) === 2);
  await page.evaluate(() => render());
  await page.waitForTimeout(100);
  check('  and a redraw leaves them where the row is', (await card.locator('.carn').innerText()) === '3/3');
  check('a post without extras is drawn as it always was',
    await page.locator('#app .post[data-post="100"] .car').count() === 0 && await page.locator('#app .post[data-post="100"] > .reel').count() === 1);
  await page.evaluate(() => { window.confirm = () => true; const go = delPost(1); setTimeout(() => { const b = document.querySelector('#ask button.bad'); if (b) b.click(); }, 50); return go; });
  const gone = await page.evaluate(() => self.__r2removed || []);
  check('deleting a post removes its extras from R2 too', ['1/u1/a.jpg', '1/u1/b.mp4', '1/u1/b.mp4.jpg'].every(k => gone.includes(k)), gone.join(', '));
});

// Ten in all: the count in the corner alone, since ten dots would crowd the row under it.
await withPage({ ...SIGNED_IN, r2: true, posters: true, extrasPost: 9 }, async page => {
  await settle(page);
  const card = page.locator('#app .post[data-post="1"]');
  check('a post with nine extras is ten slides', await card.locator('.car .track > .reel').count() === 10);
  check('  with a 1/10 count and no dots', (await card.locator('.carn').innerText()) === '1/10' && await card.locator('.cdots').count() === 0);
  await card.locator('.car .track').evaluate(t => { t.scrollLeft = t.scrollWidth; t.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(200);
  check('  and the count follows the swipe to 10/10', (await card.locator('.carn').innerText()) === '10/10');
  // The uploads go three at a time, in order, and one that fails lets the rest of its batch finish.
  const b = await page.evaluate(async () => {
    let now = 0, most = 0; const order = [], seen = [];
    await inBatches([...Array(10).keys()], XBATCH, async (x, j) => {
      now++; most = Math.max(most, now); order.push(j);
      await new Promise(r => setTimeout(r, 5 + (9 - x)));
      now--; seen.push(x);
    });
    let err = '', after = [];
    try { await inBatches([0, 1, 2, 3], 3, async x => { if (x === 0) throw new Error('x0'); await new Promise(r => setTimeout(r, 5)); after.push(x); }); }
    catch (e) { err = e.message; }
    return {most, order, n: seen.length, err, after};
  });
  check('extras upload three at a time, in order', b.most === 3 && b.n === 10 && b.order.join() === '0,1,2,3,4,5,6,7,8,9', JSON.stringify(b));
  check('  a failure lets its batch finish and stops the next', b.err === 'x0' && b.after.join() === '1,2', JSON.stringify(b));
});

// Adding them: after the live take, a strip with + under the preview. + asks camera or
// camera roll; the roll can give several; each one can be taken off again; they go up
// beside the take and the row lists them. Without the column, the take goes up alone.
async function extrasPost(page) {
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1048576, 7) });
  await page.waitForFunction(() => $('#dlg').open && !!document.querySelector('#dlg input[name=amount]'), null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  check('after the take, the strip shows it with a + beside it',
    await page.locator('#xstrip:not([hidden]) .xt').count() === 1 && await page.locator('#xstrip .xadd').count() === 1);
  check('  and says the live take comes first', /live take always comes first/.test(await page.locator('#xstrip').innerText()));
  await page.evaluate(() => { self.__realAsk = true; });   // a real sheet, to choose from
  await page.locator('#xstrip .xadd').click();
  check('  + asks: the camera or the camera roll', await page.locator('#ask[open] .col button').count() === 3);
  const roll = page.waitForEvent('filechooser');
  await page.locator('#ask .col button', { hasText: 'Choose from camera roll' }).click();
  await page.evaluate(() => { self.__realAsk = false; });
  await (await roll).setFiles([{ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(2000, 1) },
    { name: 'b.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(40000, 3) }]);
  await page.waitForTimeout(300);
  check('  the roll can give more than one', await page.locator('#xstrip .xw').count() === 3);
  await page.locator('#xstrip .xt').nth(1).click();
  check('  a tile shows in the big preview', await page.locator('#takeprev img').count() === 1 && await page.locator('#xstrip .xt.on').count() === 1);
  await page.locator('#xstrip .xx').last().click();
  await page.waitForTimeout(300);
  check('  an extra can be taken off, and the take cannot', await page.locator('#xstrip .xw').count() === 2 && await page.locator('#xstrip .xw').first().locator('.xx').count() === 0);
  check('  and they are kept on the phone with the take', await page.evaluate(async () => ((await keptTake()) || {}).extras?.length === 1));
  await page.locator('#dlg input[name=amount]').fill('20');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 20000 }).catch(() => {});
}
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  uploadReply = { status: 200, body: '{}', hold: null };
  await extrasPost(page);
  const row = await page.evaluate(() => self.__posts.at(-1));
  check('a post goes up with its extra beside the take', row && Array.isArray(row.extras) && row.extras.length === 1
    && row.extras[0].kind === 'photo' && /^1\/u1\/\d+\.jpg$/.test(row.extras[0].key) && row.video_path !== row.extras[0].key, JSON.stringify(row));
  check('  and the form lets go of them', await page.evaluate(() => composeExtras.length === 0));
});
// Eleven chosen from the roll in one go: nine fit, the + goes, and it says two were left out.
// They go up in the order they were chosen.
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  uploadReply = { status: 200, body: '{}', hold: null };
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1048576, 7) });
  await page.waitForFunction(() => $('#dlg').open && !!document.querySelector('#dlg input[name=amount]'), null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  const roll = page.waitForEvent('filechooser');
  await page.evaluate(() => xRoll());
  await (await roll).setFiles(Array.from({ length: 11 }, (_, i) => i % 3 === 2
    ? { name: `v${i}.mp4`, mimeType: 'video/mp4', buffer: Buffer.alloc(30000, i) }
    : { name: `p${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.alloc(2000, i) }));
  await page.waitForTimeout(600);
  check('eleven from the roll: nine fit, ten tiles in all', await page.locator('#xstrip .xw').count() === 10);
  check('  the + goes at ten', await page.locator('#xstrip .xadd').count() === 0);
  check('  and it says how many were left out', /up to 9 extras, so 10 in all with your take\. 2 were left out/.test(await page.locator('#ask').innerText().catch(() => '')));
  check('  the strip scrolls sideways, to the newest', await page.locator('#xstrip .xrow').evaluate(r => r.scrollWidth > r.clientWidth && r.scrollLeft > 0));
  await page.evaluate(() => { const d = $('#ask'); if (d.open) d.close(); });
  await page.locator('#xstrip .xx').last().click();
  await page.waitForTimeout(200);
  check('  taking one off brings the + back', await page.locator('#xstrip .xadd').count() === 1);
  const pick = page.waitForEvent('filechooser');
  await page.evaluate(() => xRoll());
  await (await pick).setFiles([{ name: 'z.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(2000, 9) }]);
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=amount]').fill('20');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 30000 }).catch(() => {});
  const row = await page.evaluate(() => self.__posts.at(-1));
  check('a post with nine extras goes up with all nine', row && row.extras && row.extras.length === 9
    && row.extras.map(e => e.kind).join() === 'photo,photo,video,photo,photo,video,photo,photo,photo', JSON.stringify(row && row.extras));
});
await withPage({ ...NO_WHEEL, noExtrasCol: true }, async page => {
  await settle(page);
  uploadReply = { status: 200, body: '{}', hold: null };
  await extrasPost(page);
  await page.waitForTimeout(300);
  const row = await page.evaluate(() => self.__posts.at(-1));
  check('without the column, the post still goes up with its live take', row && !row.extras && /^1\/u1\//.test(row.video_path || ''), JSON.stringify(row));
  const gone = await page.evaluate(() => self.__r2removed || []);
  check('  the extra it uploaded is let go of', gone.some(k => /^1\/u1\/\d+\.jpg$/.test(k)), gone.join(', '));
  check('  and it says so, once', /aren't switched on yet/.test(await page.locator('#ask').innerText().catch(() => '')));
});

// The feed opens on a page, not the whole history, and fetches the next as it is reached.
await withPage({ ...SIGNED_IN, manyPosts: 60 }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const first = await page.evaluate(() => S.posts.length);
  const total = 60 + 4;
  check('the feed opens on the newest page, not every post there is', first < total && first <= 40, `${first} of ${total} loaded`);
  check('  with a way to go further back', await page.locator('#app .older button').count() === 1);
  // Reaching the end of what is shown fetches the next page on its own.
  for (let i = 0; i < 6; i++) {
    await page.locator('#app .older button').scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(500);
  }
  const later = await page.evaluate(() => S.posts.length);
  check('  scrolling to the end of it fetches older posts', later > first, `${first} -> ${later}`);
  const ids = await page.locator('#app .post[data-post]').evaluateAll(els => els.map(e => e.dataset.post));
  check('  without showing any post twice', new Set(ids).size === ids.length, `${ids.length} drawn, ${new Set(ids).size} distinct`);
});

// Typing past the end of the line takes another line, rather than scrolling sideways out
// of sight, up to about six; and Enter still sends.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const box = page.locator('.post .cin [name=body]').first();
  const h0 = (await box.boundingBox()).height;
  await box.fill('this is a long comment that will not fit on one line of the box so it should wrap onto the next line instead');
  await page.waitForTimeout(100);
  const grown = await box.evaluate(t => ({h: t.getBoundingClientRect().height, sw: t.scrollWidth, cw: t.clientWidth, tag: t.tagName}));
  check('a long comment wraps onto more lines and the box grows to fit',
    grown.tag === 'TEXTAREA' && grown.h > h0 + 10 && grown.sw <= grown.cw + 1, JSON.stringify({h0, ...grown}));
  await box.fill('word '.repeat(200));
  await page.waitForTimeout(100);
  const tall = await box.evaluate(t => ({h: t.getBoundingClientRect().height, oy: getComputedStyle(t).overflowY}));
  check('  but stops at a few lines and scrolls after that', tall.h < 200 && tall.oy === 'auto', JSON.stringify(tall));
  await box.fill('short');
  await page.waitForTimeout(100);
  check('  and shrinks back when the text does', Math.abs((await box.boundingBox()).height - h0) < 2);
  const before = await page.evaluate(() => S.comments.length);
  await box.press('Enter');
  await page.waitForTimeout(600);
  check('  Enter still sends it, with no line break added',
    await page.evaluate(() => S.comments.length) === before + 1 && await page.evaluate(() => S.comments.at(-1).body) === 'short',
    await page.evaluate(() => JSON.stringify(S.comments.at(-1))));
  check('  and the box is back to one line after', Math.abs((await box.boundingBox()).height - h0) < 2);
});

// On a bad connection the app opens to what it showed last time, not to a spinner that waits
// on every request. The last good load is kept on the phone, per account, and drawn first.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const snap = () => page.evaluate(() => new Promise(res => {
    const r = indexedDB.open('quota-snap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('snap');
    r.onsuccess = () => { const q = r.result.transaction('snap').objectStore('snap').get('last'); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); };
    r.onerror = () => res(null);
  }));
  const kept = await snap();
  check('a load that works is kept on the phone, for this account',
    kept && kept.uid === 'u1' && Array.isArray(kept.data.posts) && kept.data.posts.length > 0, JSON.stringify(kept && {uid: kept.uid, posts: kept.data.posts.length}));
  const posts = await page.locator('#app .post').count();
  // The saved session is what says who this phone belongs to, without asking the network.
  // The worker would answer the reload from its own cache, around the stand-ins this test
  // routes in, so it goes first.
  await page.evaluate(async () => { localStorage['sb-test-auth-token'] = JSON.stringify({user: {id: 'u1'}});
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); });
  await page.addInitScript(() => { self.__MODE = {...self.__MODE, hang: true}; });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const shown = await page.evaluate(() => ({splash: !!document.querySelector('#app .splash'), posts: document.querySelectorAll('#app .post').length, fromSnap: S.fromSnap}));
  check('  and with a connection that never answers, the app opens to it instead of the spinner',
    !shown.splash && shown.posts === posts && shown.fromSnap === true, JSON.stringify({...shown, before: posts}));
  await page.evaluate(() => logout());
  await page.waitForTimeout(300);
  check('  and signing out throws it away', await snap() === null);
});

// A file the browser cannot decode must not become a failed post: it goes up untouched.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  lastUpload = null;
  const junk = Buffer.alloc(7 * 1048576, 3);          // over the threshold, but not a video
  await openForm(page);
  await page.locator('#dlg input[name=amount]').fill('20');
  await giveTake(page, { name: 'clip.mp4', mimeType: 'video/mp4', buffer: junk });
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !document.querySelector('#dlg').open && document.querySelector('#sendbar').hidden, null, { timeout: 60000 }).catch(() => {});
  check('an undecodable file falls back to the original', lastUpload && lastUpload.length === junk.length,
    `sent ${lastUpload ? lastUpload.length : 'nothing'} of ${junk.length} bytes`);
});

// The crew: one list, current streak first, with how typical that is under it. It used to
// be two lists of the same people — today's, and a leaderboard below it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(200);
  const rows = await page.locator('#app .crew .mrow').evaluateAll(els => els.map(e => e.innerText.replace(/\n/g, ' ')));
  check('the group has one Crew list, a row each', rows.length === 2 && await page.locator('#app .card.list .mrow').count() === 2, rows.join(' // '));
  check('  and no leaderboard or Today list beside it', await page.locator('#app h3:has-text("Leaderboard"), #app h3:has-text("Today")').count() === 0
    && await page.locator('#app .rank').count() === 0 && await page.locator('#app h3:has-text("Crew")').count() === 1);
  // Sam has three days running, Ari has today only, so Sam is first.
  check('  ranked by streak', /Sam/.test(rows[0] || '') && /Ari/.test(rows[1] || ''), rows.join(' // '));
  check('  with the 30-day rate as a small line', /hit the quota \d+% of the last \d+ days/.test(rows[0] || '')
    && await page.locator('#app .crew .mrow .rate').count() === 2, rows[0]);
  check('  today\'s progress as a chip', /\b\d+\/50\b/.test(rows[0] || '') && /\b50\/50\b/.test(rows[1] || ''), rows.join(' // '));
  check('  and the streak in days', /3 days/i.test(rows[0] || ''), rows[0]);
  check('  with the line about who is still out kept above it', await page.locator('#app .missline').count() === 1);
});

// An inner screen keeps the tab it was opened from lit, with the underline under it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const lit = () => page.evaluate(() => { const b = document.querySelector('#bar button.on'), i = document.querySelector('#bar .ind');
    return b ? b.dataset.tab + ':' + i.style.getPropertyValue('--o') : 'none'; });
  await page.evaluate(() => { openGroup(1); render(); });
  check('inside a group, Groups stays lit', await lit() === 'groups:1', await lit());
  await page.evaluate(() => { openWho('u2'); render(); });
  check('  and on a member\'s profile from it', await lit() === 'groups:1', await lit());
  await page.evaluate(() => { go('profile'); openSettings(); render(); });
  check('in Settings, Profile stays lit', await lit() === 'profile:1', await lit());
  await page.evaluate(() => { go('feed'); openWho('u2'); render(); });
  check('a profile opened from the feed keeps Feed lit', await lit() === 'feed:1', await lit());
});

// ---- wheels
// The wheel is a gate, so the first thing to prove is that it actually gates: you cannot
// reach the post form with a spin outstanding, and you meet the wheel instead of an error.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('spin day is announced on the feed', (await page.innerText('#app')).includes('Today is wheel spin day'));
  await page.locator('.bar .add').click();
  await page.waitForTimeout(300);
  const dlgText = await page.locator('#dlg').innerText();
  check('  trying to post opens the wheel, not the form', dlgText.includes('Challenge') && !dlgText.includes('Video proof'), dlgText.slice(0, 120));
  check('  and the wheel is drawn with a slice per option', await page.locator('#dlg .wheel-face path').count() === 4);
});

// The result is the database's, and the wheel is turned to it. A second call must return
// the same row rather than rolling again, which is what stops a force-quit re-spin.
await withPage({ ...SIGNED_IN, pick: 2 }, async page => {
  await settle(page);
  await page.locator('#app button:has-text("Spin")').first().click();
  await page.locator('#dlg button.primary').click();          // Spin
  await page.waitForFunction(() => document.querySelector('#lt0')?.textContent, null, { timeout: 15000 });
  check('the wheel lands on what the database picked', (await page.locator('#lt0').innerText()) === 'plank 3 min',
    await page.locator('#lt0').innerText());

  // The face is rotated so that slice sits under the pointer at the top.
  const deg = await page.locator('#sw0').evaluate(el => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    return ((Math.atan2(m.b, m.a) * 180 / Math.PI) % 360 + 360) % 360;
  });
  const wanted = ((5 * 360 - (2 + 0.5) * 360 / 4) % 360 + 360) % 360;
  check('  with the wheel actually turned to that slice', Math.abs(deg - wanted) < 2, `${deg.toFixed(1)}° vs ${wanted}°`);

  // The chained day wheel follows on its own.
  await page.waitForFunction(() => document.querySelector('#lt1')?.textContent, null, { timeout: 15000 });
  check('  then the day wheel follows without being asked', /On \d+ days?|No days/.test(await page.locator('#lt1').innerText()),
    await page.locator('#lt1').innerText());

  const spins = await page.evaluate(() => self.__spins.length);
  check('  and only one spin was recorded', spins === 1, `${spins} spins`);
});

// Once spun, the group shows what you got, everyone else's, and the days to tick off.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  await page.locator('#app button:has-text("Spin")').first().click();
  await page.locator('#dlg button.primary').click();          // Spin
  await page.waitForFunction(() => document.querySelector('#lt1')?.textContent, null, { timeout: 20000 });
  await page.locator('#dlg button.primary').click();          // OK
  await page.waitForTimeout(500);
  const text = await page.innerText('#app');
  check('the group shows your result', text.includes('100 burpees'), text.slice(0, 300));
  check('  and says who has not spun', text.includes('Sam: not spun yet'));
  check('  and posting is no longer blocked', await page.evaluate(() => dueIn(S.groups[0]).length) === 0);

  // The days are no longer ticked by hand: each one shows, and fills when that day's
  // quota has been met with the challenge. Nothing has been posted here yet, so none are.
  check('  with a day shown for each day of the cycle so far', await page.locator('.tick').count() >= 1,
    `${await page.locator('.tick').count()} days`);
  check('  none of them filled in yet', await page.locator('.tick.on').count() === 0);
});

// The builder: what goes on the wheel, how often, and the day wheel it chains to.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { S.spins = [{ wheel_id: 7, user_id: 'u1', cycle: 2, id: 1, results: [], days_required: 0 }]; render(); openGroup(1); });
  await page.waitForTimeout(200);
  await page.locator('button:has-text("Manage")').click();          // v93 moved it here
  await page.locator('#dlg button:has-text("Edit group")').click();
  await page.locator('#dlg button:has-text("add wheel")').click();
  await page.locator('#dlg textarea[name=segments]').fill('cold plunge\nsauna\nrun');
  await page.locator('#dlg input[name=name]').fill('Recovery');
  await page.locator('#dlg input[name=every]').fill('4');
  await page.locator('#dlg input[name=days]').fill('1, 2');
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(400);
  const saved = await page.evaluate(() => self.__saved);
  check('the builder saves a chain of two wheels', saved && saved.p_stages.length === 2, JSON.stringify(saved));
  check('  with the slices typed in', saved && saved.p_stages[0].segments.join('|') === 'cold plunge|sauna|run', JSON.stringify(saved && saved.p_stages[0]));
  check('  and the cadence', saved && saved.p_every === 4, String(saved && saved.p_every));
});

// A day wheel cannot ask for more days than the cycle has. The database refuses it too;
// this is so it is caught before anyone waits on a round trip.
await withPage(SIGNED_IN, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { S.spins = [{ wheel_id: 7, user_id: 'u1', cycle: 2, id: 1, results: [], days_required: 0 }]; render(); openGroup(1); });
  await page.waitForTimeout(200);
  await page.locator('button:has-text("Manage")').click();          // v93 moved it here
  await page.locator('#dlg button:has-text("Edit group")').click();
  await page.locator('#dlg button:has-text("add wheel")').click();
  await page.locator('#dlg input[name=name]').fill('Bad');
  await page.locator('#dlg textarea[name=segments]').fill('a\nb');
  await page.locator('#dlg input[name=every]').fill('3');
  await page.locator('#dlg input[name=days]').fill('1, 9');
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(300);
  check('a day wheel longer than the cycle is refused', alerts.some(a => /ask for 3 at most/.test(a)), alerts.join(' | '));
});

// breaks_streak: a cycle that closed with the challenge unfinished ends the streak on the
// day it closed. Sam has hit the quota three days running, so the streak is only about the
// challenge here.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const before = await page.evaluate(() => streak(S.groups[0], 'u2'));
  check('a wheel that does not break the streak leaves it alone', before === 3, `streak ${before}`);

  // Turn it on, with a cycle that closed yesterday and no spin against it.
  const after = await page.evaluate(() => {
    const w = S.wheels[0];
    w.breaks_streak = true;
    w.every_days = 1;                       // so every day is a cycle that closes
    w.starts_on = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
    return streak(S.groups[0], 'u2');
  });
  check('  and one that does breaks it', after === 0, `streak ${after}`);

  // Finishing it keeps the streak. A day is finished by posting the day's quota with the
  // challenge, so that is what this puts there.
  const kept = await page.evaluate(() => {
    const w = S.wheels[0], y = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const c = cycleOf(w, y);
    S.spins = [...S.spins, {id: 99, wheel_id: w.id, user_id: 'u2', cycle: c, days_required: 1,
      results: [{seq: 0, kind: 'challenge', value: 'decline', i: 0, segs: ['decline']}]}];
    S.totals.push({g: 1, u: 'u2', d: y, m: 'pushups', n: 50, sp: 99, ch: 'decline'});
    return streak(S.groups[0], 'u2');
  });
  check('  and finishing the challenge keeps it', kept >= 1, `streak ${kept}`);

  // The quota chips and the completion rate stay about the quota alone.
  const rate = await page.evaluate(() => window.rate(S.groups[0], 'u2').n);
  check('  while the completion rate still counts quota days only', rate === 3, `${rate} days`);
});

// A wheel belongs to whoever made it. Everyone else has to spin it, so everyone else can
// look at it — they just cannot change it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(200);
  await page.locator('.wh .top').first().click();
  await page.waitForTimeout(300);
  const text = await page.locator('#dlg').innerText();
  check('opening a wheel shows what is on it', /100 burpees/.test(text) && /5k run/.test(text), text.slice(0, 200));
  check('  and how often it is spun', /every 5 days/.test(text), text.slice(0, 200));
  check('  drawn as the wheel itself', await page.locator('#dlg .wheel-face').count() === 2);
  check('  and the maker gets an Edit button', await page.locator('#dlg button:has-text("Edit")').count() === 1);
  await page.locator('#dlg button:has-text("Edit")').click();
  await page.waitForTimeout(200);
  check('  which opens the editor', await page.locator('#dlg textarea[name=segments]').count() === 1);
});

await withPage({ ...SIGNED_IN, theirWheel: true }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(200);
  await page.locator('.wh .top').first().click();
  await page.waitForTimeout(300);
  const text = await page.locator('#dlg').innerText();
  check('someone else\'s wheel still shows its options', /100 burpees/.test(text), text.slice(0, 200));
  check('  but offers no Edit', await page.locator('#dlg button:has-text("Edit")').count() === 0, text.slice(0, 200));
  check('  and says who to ask', /Only Sam can change this/.test(text), text.slice(0, 200));
  // Even reached directly, the editor refuses and falls back to the read-only view.
  await page.evaluate(() => wheelDlg(1, S.wheels[0]));
  await page.waitForTimeout(200);
  check('  and the editor cannot be opened around it', await page.locator('#dlg textarea[name=segments]').count() === 0);
});

// Sitting a cycle out: you can post without spinning, nothing is held against you, and
// the wheel is back next time.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  page.on('dialog', () => {});                      // the confirm is auto-dismissed by withPage
  await page.locator('#app button:has-text("Spin")').first().click();
  await page.waitForTimeout(300);
  check('the wheel offers a way out', await page.locator('#dlg button:has-text("Sit out")').count() === 1);
  check('  and says when it comes back', /It comes back/.test(await page.locator('#dlg').innerText()));
});

await withPage(SIGNED_IN, async page => {
  await settle(page);
  // Take the choice directly: the confirm() in front of it is dismissed by the harness.
  await page.evaluate(async () => { await sb.rpc('sit_out', {p_wheel: 7, p_day: today()}); await load(); });
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(300);
  const text = await page.innerText('#app');
  check('sitting out shows on your own wheel', /Sitting this one out/.test(text), text.slice(0, 400));
  check('  with no days to tick off', await page.locator('.tick').count() === 0);
  check('  and posting is no longer blocked', await page.evaluate(() => dueIn(S.groups[0]).length) === 0);
  check('  with a Spin still there on the wheel, for changing your mind',
    await page.locator('#app .wh button:has-text("Spin")').count() === 1);

  // The obligation goes with it. Checked both ways round on the same closed cycle, or
  // "does not break the streak" would pass just as well if nothing ever broke it.
  const res = await page.evaluate(() => {
    const w = S.wheels[0];
    w.breaks_streak = true;
    w.every_days = 1;                     // so yesterday is a cycle that has closed
    w.starts_on = daysAgo(10);
    const y = daysAgo(1), c = cycleOf(w, y);
    const row = extra => [{id: 900, wheel_id: w.id, user_id: 'u1', cycle: c, results: [], days_required: 1, ...extra}];
    S.spins = row({sat_out: false});
    const unfinished = brokeStreak(S.groups[0], 'u1', y);
    S.spins = row({sat_out: true});
    return {unfinished, sat: brokeStreak(S.groups[0], 'u1', y)};
  });
  check('  an unfinished challenge still breaks the streak', res.unfinished === true, JSON.stringify(res));
  check('  and a cycle sat out does not', res.sat === false, JSON.stringify(res));
});

// A spin whose first try is lost to the connection is tried again on its own, quietly: a
// spin is one per person per cycle, so asking twice cannot roll twice.
await withPage({ ...SIGNED_IN, spinDrop: true }, async (page, alerts) => {
  await settle(page);
  await page.locator('#app button:has-text("Spin")').first().click();
  await page.waitForTimeout(300);
  await page.locator('#dlg button:has-text("Spin")').click();
  await page.locator('#dlg button:has-text("OK")').waitFor({ timeout: 20000 }).catch(() => {});
  check('a spin that loses its first try to the connection goes through on the second, with no error shown',
    await page.locator('#dlg button:has-text("OK")').count() === 1 && alerts.length === 0
    && await page.evaluate(() => self.__spinDropped === true), alerts.join(' | '));
});

// Changing your mind after sitting out: the group screen's wheel offers the spin, the
// dialog does not offer sitting out again, and the result replaces the sit-out.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('sit_out', {p_wheel: 7, p_day: today()}); await load(); openGroup(1); });
  await page.waitForTimeout(300);
  await page.locator('#app .wh button:has-text("Spin")').click();
  await page.waitForTimeout(300);
  check('spinning after sitting out opens the wheel', await page.locator('#dlg .wheel-face').count() > 0
    && await page.locator('#dlg button:has-text("Sit out")').count() === 0, await page.locator('#dlg').innerText());
  await page.locator('#dlg button:has-text("Spin")').click();
  await page.locator('#dlg button:has-text("OK")').waitFor({ timeout: 20000 }).catch(() => {});
  await page.locator('#dlg button:has-text("OK")').click().catch(() => {});
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => ({ sat: S.spins.filter(x => x.wheel_id === 7 && x.user_id === 'u1').map(x => x.sat_out),
    text: document.querySelector('#app .wh') && document.querySelector('#app .wh').innerText }));
  check('  and the result replaces sitting out', after.sat.length === 1 && after.sat[0] === false
    && !/Sitting this one out/.test(after.text || ''), JSON.stringify(after));
});

// A result already seen cannot be walked away from: the app does not offer it, and the
// database refuses it. The schema tests cover the refusal; this is that the UI agrees.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('spin', {p_wheel: 7, p_day: today()}); await load(); openGroup(1); });
  await page.waitForTimeout(300);
  check('once spun, there is nothing left to sit out', await page.locator('#dlg button:has-text("Sit out")').count() === 0);
  const after = await page.evaluate(async () => {
    const {data} = await sb.rpc('sit_out', {p_wheel: 7, p_day: today()});
    return data.sat_out;
  });
  check('  and asking anyway leaves the result standing', after === false, String(after));
});

// ---- the challenge on a post
// The wheel gives you a modifier; the post says you did the group's exercise with it, and
// the day fills itself from that rather than from a tick.
await withPage({ ...SIGNED_IN, pick: 0, samSpun: true }, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('spin', {p_wheel: 7, p_day: today()}); await load(); });
  await openForm(page);
  await page.waitForTimeout(300);
  // Off to begin with. A box that arrives ticked gets posted ticked by people who never
  // read it, and a challenge day nobody decided to claim is worth nothing.
  check('posting offers the challenge, unticked', await page.locator('#dlg input[name=chal]').count() === 1
    && !await page.locator('#dlg input[name=chal]').isChecked());
  const chal = page.locator('#dlg .chal');
  const label = await chal.innerText();
  check('  naming the one that is yours', /100 burpees/.test(label), label);
  check('    and saying what ticking it would mean', /did this with your challenge/i.test(label), label);
  check('  with nothing to choose between', await page.locator('#dlg select[name=chal]').count() === 0);
  // Fine print gets scrolled past. This has to be something you cannot miss on the way
  // to Post: a box of its own, as wide as the form, the height of a control.
  const box = await chal.boundingBox(), sheet = await page.locator('#dlg').boundingBox();
  check('  standing out rather than sitting in the small print',
    box && sheet && box.width > sheet.width * 0.8 && box.height >= 48, JSON.stringify(box));

  await page.locator('#dlg input[name=chal]').check();
  await page.locator('#dlg input[name=amount]').fill('50');
  await giveTake(page, { name: 'c.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1024, 5) });
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(900);

  const sent = await page.evaluate(() => self.__posts.at(-1));
  check('  and the post records the challenge', sent && sent.challenge === '100 burpees', JSON.stringify(sent));
  const mySpin = await page.evaluate(() => S.spins.find(sp => sp.user_id === 'u1').id);
  check('  pinned to your own spin, not the one it was borrowed from',
    sent && sent.spin_id === mySpin, `post ${JSON.stringify(sent)} vs own spin ${mySpin}`);
});

// Left unticked, a post carries no challenge — which is what happens if nobody touches it.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('spin', {p_wheel: 7, p_day: today()}); await load(); });
  await openForm(page);
  await page.waitForTimeout(300);
  // Left alone, which is now the default rather than something to undo.
  await page.locator('#dlg input[name=amount]').fill('50');
  await giveTake(page, { name: 'c.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1024, 5) });
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(900);
  const sent = await page.evaluate(() => self.__posts.at(-1));
  check('  and the post carries no challenge', sent && sent.challenge === null, JSON.stringify(sent));
});

// Today's reps say whether today is in hand; the challenge days say how the cycle is
// going. Both belong on the feed, together, or the days are somewhere nobody looks.
await withPage({ ...SIGNED_IN, pick: 0, noDayWheel: true }, async page => {
  await settle(page);
  const need = await page.evaluate(async () => {
    await sb.rpc('spin', {p_wheel: 7, p_day: today()});
    await load();
    const sp = S.spins.find(x => x.user_id === 'u1'), g = S.groups[0];
    S.totals.push({g: g.id, u: 'u1', d: today(), m: 'pushups', n: 50, sp: sp.id, ch: effChallenge(sp)});
    render();
    return requiredDays(S.wheels[0], sp);
  });
  const head = await page.innerText('.hdr');
  check('the feed counts the quota and the challenge days side by side',
    /\/50\b/.test(head) && need > 1 && new RegExp(`1/${need} challenge days`).test(head), head);
  check('  naming the challenge, not just calling it one',
    head.includes(await page.evaluate(() => effChallenge(S.spins.find(x => x.user_id === 'u1')))), head);
  await page.setViewportSize({ width: 951, height: 669 });
  await page.waitForTimeout(200);
  const wide = await page.innerText('main .col1');
  check('  and on an open foldable the challenge days are still there, the quota on its card', new RegExp(`1/${need} challenge days`).test(wide) && /\/ ?50\b/.test(wide), wide);
});

// Sitting the cycle out leaves nothing to count, so nothing is claimed on the feed either.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('sit_out', {p_wheel: 7, p_day: today()}); await load(); });
  check('  and sitting out shows no challenge tile at all',
    !/challenge day/.test(await page.innerText('.hdr')), await page.innerText('.hdr'));
});

// The feed and the tracker read off the same thing.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  const view = await page.evaluate(async () => {
    await sb.rpc('spin', {p_wheel: 7, p_day: today()});
    await load();
    const sp = S.spins[0], g = S.groups[0];
    // a full day's quota, all of it with the challenge that is actually theirs
    S.totals.push({g: g.id, u: 'u1', d: today(), m: 'pushups', n: 50, sp: sp.id, ch: effChallenge(sp)});
    S.posts.unshift({id: 999, groupId: g.id, userId: 'u1', metric: 'pushups', amount: 50,
      caption: '', path: 'x', day: today(), ts: Date.now(), challenge: 'decline', spinId: sp.id});
    openGroup(1);
    return {days: challengeDays(g, sp).length, required: sp.days_required, done: challengeDone(g, sp)};
  });
  check('a full day with the challenge fills a day', view.days === 1, JSON.stringify(view));
  await page.waitForTimeout(200);
  const text = await page.innerText('#app');
  check('  the tracker counts it', new RegExp(`1 of ${view.required} day`).test(text), text.slice(0, 600));
  // The badge is uppercased by CSS, and innerText reports it that way, so match loosely.
  const badges = await page.locator('#app .badge').allInnerTexts();
  check('  and the feed says what was done', badges.some(b => /^\+50 DECLINE PUSHUPS$/i.test(b)), badges.join(' | '));

  // The same amount of the same exercise, done without the challenge, adds nothing.
  const without = await page.evaluate(() => {
    const g = S.groups[0], sp = S.spins[0], d = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    S.totals.push({g: g.id, u: 'u1', d, m: 'pushups', n: 50, sp: null, ch: null});
    return challengeDays(g, sp).length;
  });
  check('  but the same work without it does not', without === 1, String(without));

});

// Only your own challenge counts. Posting something labelled as a different one — one
// somebody else got, or one you swapped away from — does nothing for your days.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    await sb.rpc('spin', {p_wheel: 7, p_day: today()});
    await load();
    const g = S.groups[0], sp = S.spins.find(x => x.user_id === 'u1');
    const mine = effChallenge(sp);
    // a full day's quota, but labelled with somebody else's challenge
    S.totals.push({g: g.id, u: 'u1', d: today(), m: 'pushups', n: 50, sp: sp.id, ch: 'knuckle'});
    const wrong = challengeDays(g, sp).length;
    // the same work, labelled with the one that is actually theirs
    S.totals.push({g: g.id, u: 'u1', d: today(), m: 'pushups', n: 50, sp: sp.id, ch: mine});
    return {mine, wrong, right: challengeDays(g, sp).length};
  });
  check('a day labelled with the wrong challenge does not count', r.wrong === 0, JSON.stringify(r));
  check('  and the same work with your own does', r.right === 1, JSON.stringify(r));
});

// You can only take somebody else's when the wheel sent you there.
await withPage({ ...SIGNED_IN, borrowWheel: true, samSpun: true }, async page => {
  await settle(page);
  await page.evaluate(async () => { await sb.rpc('spin', {p_wheel: 7, p_day: today()}); await load(); openGroup(1); });
  await page.waitForTimeout(300);
  check('landing on the borrow slice asks whose', /Pick whose you are doing/.test(await page.innerText('#app')),
    (await page.innerText('#app')).slice(0, 400));
  check('  and nothing can count until then', await page.evaluate(() => effChallenge(S.spins.find(x => x.user_id === 'u1'))) === '');

  await page.locator('#app button:has-text("Choose whose")').click();
  await page.waitForTimeout(300);
  const offered = await page.locator('#dlg .list b').allInnerTexts();
  check('  offering what the others got', offered.includes('5k run'), offered.join(' | '));
  check('  and never the borrow slice itself', !offered.some(t => /Someone else/.test(t)), offered.join(' | '));

  await page.locator('#dlg button:has-text("Take it")').first().click();
  await page.waitForTimeout(400);
  check('  taking one makes it yours', await page.evaluate(() => effChallenge(S.spins.find(x => x.user_id === 'u1'))) === '5k run');
  check('  and the group says it was borrowed', /borrowed/.test(await page.innerText('#app')));
});

// A wheel with no day wheel on it means every day it is running, not one day. Read off
// the wheel rather than the spin, so it is right for spins taken before the rule existed.
await withPage({ ...SIGNED_IN, pick: 0, noDayWheel: true }, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    await sb.rpc('spin', {p_wheel: 7, p_day: today()});
    await load();
    const w = S.wheels[0], sp = S.spins.find(x => x.user_id === 'u1');
    // the spin still says 1, because that is what a wheel with no day stage stores
    return {stored: sp.days_required, need: requiredDays(w, sp), cycle: w.every_days};
  });
  check('with no day wheel, the whole cycle is the target', r.need === r.cycle, JSON.stringify(r));
  check('  not the 1 the spin recorded', r.stored === 1 && r.need !== r.stored, JSON.stringify(r));

  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(200);
  const text = await page.innerText('#app');
  check('  and the tracker says so', new RegExp(`0 of ${r.cycle} days done`).test(text), text.slice(0, 500));
});

// With a day wheel, what it landed on still governs.
await withPage({ ...SIGNED_IN, pick: 0 }, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    await sb.rpc('spin', {p_wheel: 7, p_day: today()});
    await load();
    const w = S.wheels[0], sp = S.spins.find(x => x.user_id === 'u1');
    return {stored: sp.days_required, need: requiredDays(w, sp), cycle: w.every_days};
  });
  check('with a day wheel, the wheel still decides', r.need === r.stored && r.need !== r.cycle, JSON.stringify(r));
});

// ---- Quota's camera
// The camera is the app's own again, and Chromium's fake camera and microphone are real
// enough to drive it end to end: a moving picture, a tone, a recorder that writes a file.
// Wraps getUserMedia so a case can see which tracks were handed out and whether every one
// of them was let go — a camera left on behind a closed screen is the failure that matters.
const camSpy = page => page.evaluate(() => {
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  self.__tracks = []; self.__asks = [];
  navigator.mediaDevices.getUserMedia = async c => {
    self.__asks.push(JSON.parse(JSON.stringify(c)));
    const s = await gum(c); self.__tracks.push(...s.getTracks()); return s;
  };
  // Two cameras, the way a phone has: Chromium's fake one is a single device.
  const en = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
  navigator.mediaDevices.enumerateDevices = async () => {
    const ds = await en();
    return [...ds, {kind: 'videoinput', deviceId: 'back', label: 'Back Camera', groupId: 'b'}];
  };
});
const liveTracks = page => page.evaluate(() => self.__tracks.filter(t => t.readyState === 'live').map(t => t.kind).sort().join(','));
const camReady = page => page.waitForFunction(() => typeof CAM !== 'undefined' && CAM.step === 'ready', null, {timeout: 8000}).then(() => true, () => false);

// A clip, from the + button to the form.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  let chose = false;
  page.on('filechooser', () => { chose = true; });
  await page.locator('#dlg button:has-text("Record")').click();
  const ready = await camReady(page);
  const cam = await page.evaluate(() => ({open: $('#cam').open, w: $('#campre').videoWidth, mode: CAM.mode,
    green: getComputedStyle(document.querySelector('#camgo i')).backgroundColor,
    modes: [...document.querySelectorAll('#cammodes button')].filter(b => !b.hidden).map(b => b.textContent + (b.classList.contains('on') ? '*' : '')).join('|')}));
  check('Record opens Quota\'s own camera, with a live picture', ready && cam.open && cam.w > 0 && !chose, JSON.stringify(cam));
  check('  in video, with Video and Photo to swap between', cam.mode === 'video' && cam.modes === 'Video*|Photo', cam.modes);
  check('  and a green record button', cam.green === 'rgb(47, 211, 111)', cam.green);
  check('  with the camera and the microphone on', await liveTracks(page) === 'audio,video', await liveTracks(page));
  const fills = await page.evaluate(() => { const r = $('#campre').getBoundingClientRect(); return r.width >= innerWidth - 2 && r.height >= innerHeight - 2; });
  check('  and the picture filling the screen, not boxed in black', fills
    && await page.evaluate(() => getComputedStyle($('#campre')).objectFit) === 'cover');
  // A lit screen around a clip never lit anyone (a thin border, then a ring light, both
  // tried): there is no front flash for clips.
  check('  no flash offered on the front camera for a clip', await page.locator('#camflash').isHidden()
    && await page.evaluate(() => !document.querySelector('.camring')));
  check('  flip and the timer are there', await page.locator('#camflip').isVisible() && await page.locator('#camtimer').isVisible());

  await page.locator('#camgo').click();
  await page.waitForTimeout(1700);
  const rec = await page.evaluate(() => ({step: CAM.step, clock: $('#camclock').textContent, clockShown: !$('#camclock').hidden,
    sq: document.querySelector('#camgo').classList.contains('rec'), modes: $('#cammodes').hidden, flip: $('#camflip').hidden}));
  check('  tapping it records, with a running clock', rec.step === 'recording' && rec.clockShown && /0:01/.test(rec.clock), JSON.stringify(rec));
  check('    and no limit on how long', !/\//.test(rec.clock) && await page.evaluate(() => camRecMax()) === Infinity, rec.clock);
  check('    the button turns into a stop square, and the modes and flip step aside', rec.sq && rec.modes && rec.flip, JSON.stringify(rec));
  await page.locator('#camgo').click();
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 6000}).catch(() => {});
  await page.waitForTimeout(600);
  const took = await page.evaluate(() => ({open: $('#cam').open, size: recorded && recorded.size, type: recorded && recorded.type,
    shown: !!document.querySelector('#takeprev video'), again: ($('#recbtn') || {}).textContent}));
  check('  tapping again stops it: the camera closes and the clip is on the form', !took.open && took.size > 2048 && /^video\//.test(took.type) && took.shown,
    JSON.stringify(took));
  check('    to watch back, and retake it if it was not right', took.again === 'Retake', took.again);
  check('  and the camera and microphone are off', await liveTracks(page) === '', await liveTracks(page));
  check('  with nothing said about it', alerts.length === 0, alerts.join(' | '));
});

// A flip never goes through black: the picture on screen is held still over the camera
// until the next one is up, then fades; the buttons are not dimmed meanwhile; and closing
// the camera mid-switch leaves no still and no camera running behind it.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.evaluate(() => openCam());
  await camReady(page);
  await page.waitForTimeout(300);
  const mid = await page.evaluate(() => {
    camFlip();
    const still = document.querySelector('#cam .camfreeze'), go = document.querySelector('#camgo');
    return { still: !!still && getComputedStyle(still).opacity === '1', step: CAM.step, goOpacity: getComputedStyle(go).opacity, dim: getComputedStyle(document.querySelector('#camflip')).opacity };
  });
  check('a flip holds the last picture still on screen while the next camera starts', mid.still && mid.step === 'starting', JSON.stringify(mid));
  check('  and the buttons are not dimmed meanwhile', mid.goOpacity === '1' && mid.dim === '1', JSON.stringify(mid));
  await camReady(page);
  await page.waitForTimeout(400);
  check('  and once the new one is up the still is gone', await page.evaluate(() => !document.querySelector('#cam .camfreeze')));
  await page.evaluate(() => { camModeTo('photo'); camX(); });
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => ({ open: $('#cam').open, still: document.querySelectorAll('#cam .camfreeze').length }));
  check('  closing mid-switch leaves no still behind', !after.open && after.still === 0, JSON.stringify(after));
  check('  and no camera running', await liveTracks(page) === '', await liveTracks(page));
});
// A picture, by swiping across to Photo, and the timer counting it in.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.evaluate(() => openCam());
  await camReady(page);
  const b = await page.locator('#camview').boundingBox();
  await page.mouse.move(b.x + b.width * 0.8, b.y + b.height / 2); await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.2, b.y + b.height / 2, {steps: 6}); await page.mouse.up();
  await camReady(page);
  const pm = await page.evaluate(() => ({mode: CAM.mode, white: document.querySelector('#camgo').classList.contains('pic')}));
  check('swiping across the picture switches to Photo', pm.mode === 'photo' && pm.white, JSON.stringify(pm));
  check('  and a picture does not keep the microphone on', await liveTracks(page) === 'video', await liveTracks(page));
  await page.locator('#camtimer').click();
  check('  the timer goes to three seconds', await page.evaluate(() => CAM.timer) === 3 && /3s/.test(await page.locator('#camtimer').innerText()));
  await page.locator('#camgo').click();
  await page.waitForTimeout(1200);
  const counting = await page.evaluate(() => ({n: $('#camcount').textContent, shown: !$('#camcount').hidden, open: $('#cam').open}));
  check('  and counts it in before taking it', counting.shown && counting.open && /^[12]$/.test(counting.n), JSON.stringify(counting));
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 6000}).catch(() => {});
  await page.waitForTimeout(400);
  const pic = await page.evaluate(() => ({size: recorded && recorded.size, type: recorded && recorded.type, shown: !!document.querySelector('#takeprev img')}));
  check('    then the picture is on the form', pic.size > 1024 && pic.type === 'image/jpeg' && pic.shown, JSON.stringify(pic));
  check('  and the camera is off', await liveTracks(page) === '', await liveTracks(page));
  check('  with nothing said about it', alerts.length === 0, alerts.join(' | '));
});

// Front and back in one picture: the back camera, then you, side by side.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.locator('#dlg button:has-text("Photo")').click();
  await camReady(page);
  check('Photo opens the camera on a picture', await page.evaluate(() => CAM.mode) === 'photo');
  check('  with a front-and-back button', await page.locator('#camdual').isVisible());
  await page.locator('#camdual').click();
  await camReady(page);
  const d = await page.evaluate(() => ({dual: $('#cam').classList.contains('dual'), facing: CAM.facing, flip: $('#camflip').hidden,
    asked: self.__asks.at(-1).video.facingMode}));
  check('  which turns to the back camera and splits the screen', d.dual && d.facing === 'environment' && d.flip, JSON.stringify(d));
  await page.locator('#camgo').click();
  await page.waitForFunction(() => $('#cam').classList.contains('second'), null, {timeout: 8000}).catch(() => {});
  const mid = await page.evaluate(() => ({second: $('#cam').classList.contains('second'), facing: CAM.facing, half: !!$('#camhalf').getAttribute('src'),
    count: !$('#camcount').hidden}));
  check('  the back one is taken and held on the left, and the front one straight after with no count', mid.second && mid.facing === 'user' && mid.half && !mid.count,
    JSON.stringify(mid));
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 8000}).catch(() => {});
  await page.waitForTimeout(400);
  const out = await page.evaluate(async () => {
    if (!recorded) return null;
    const bm = await createImageBitmap(recorded);
    const c = Object.assign(document.createElement('canvas'), {width: bm.width, height: bm.height});
    const g = c.getContext('2d'); g.drawImage(bm, 0, 0);
    const at = (x, y) => [...g.getImageData(x, y, 1, 1).data].slice(0, 3);
    return {w: bm.width, h: bm.height, type: recorded.type, mid: at(bm.width / 2, bm.height / 2), above: at(bm.width / 4, 40)};
  });
  check('  and the picture is the two side by side, with a green line between',
    out && out.w === 1080 && out.h === 1920 && out.type === 'image/jpeg' && out.mid[1] > 150 && out.mid[0] < 120, JSON.stringify(out));
  check('    and the space above them is a blur of the picture, not black', out && out.above.some(v => v > 30), JSON.stringify(out && out.above));
  check('  then the camera is off', await liveTracks(page) === '', await liveTracks(page));
  check('  and remembers nothing it should not: the next one opens facing you', await page.evaluate(() => camSavedFacing()) === 'user');
  check('  with nothing said about it', alerts.length === 0, alerts.join(' | '));
});

// Every way out leaves the camera off — and a clip being recorded is kept, not lost.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.evaluate(() => openCam());
  await camReady(page);
  await page.locator('#camx').click();
  await page.waitForTimeout(300);
  check('✕ closes the camera and turns it off', !(await page.evaluate(() => $('#cam').open)) && await liveTracks(page) === '', await liveTracks(page));
  check('  leaving the form as it was, with nothing on it', await page.evaluate(() => $('#dlg').open && !recorded));

  await page.evaluate(() => openCam());
  await camReady(page);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('  Escape does the same', !(await page.evaluate(() => $('#cam').open)) && await liveTracks(page) === '');

  // Closed while it is still starting: the camera that arrives afterwards is let go of.
  await page.evaluate(() => { openCam(); camX(); });
  await page.waitForTimeout(1500);
  check('  closed before it had even started, it still ends up off', !(await page.evaluate(() => $('#cam').open)) && await liveTracks(page) === '',
    await liveTracks(page));

  await page.evaluate(() => openCam());
  await camReady(page);
  await page.locator('#camgo').click();
  await page.waitForTimeout(1300);
  await page.locator('#camx').click();
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 6000}).catch(() => {});
  await page.waitForTimeout(500);
  check('  ✕ in the middle of a clip stops it and keeps what was filmed',
    await page.evaluate(() => !!recorded && recorded.size > 2048 && /^video\//.test(recorded.type)) && await liveTracks(page) === '');

  // The app put away mid-clip — a call, the lock button, the home screen — pauses the clip
  // rather than ending it, and it carries on when the app is back: one clip, nothing lost.
  await page.evaluate(() => { recorded = null; openCam(); });
  await camReady(page);
  await page.locator('#camgo').click();
  await page.waitForTimeout(1300);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(1500);
  const gone = await page.evaluate(() => ({open: $('#cam').open, rec: !!CAM.rec, state: CAM.rec && CAM.rec.state, paused: !!CAM.pausedAt}));
  check('  the app being put away mid-clip pauses it, not ends it', gone.open && gone.rec && gone.state === 'paused' && gone.paused, JSON.stringify(gone));
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(1300);
  const resumed = await page.evaluate(() => ({state: CAM.rec && CAM.rec.state, step: CAM.step, secs: camElapsed() / 1000}));
  check('    and it carries on recording when the app is back, not counting the time away',
    resumed.state === 'recording' && resumed.step === 'recording' && resumed.secs > 2 && resumed.secs < 3.4, JSON.stringify(resumed));
  // A call or Siri taking the sound for a moment mutes a track; the clip keeps going.
  await page.evaluate(() => { const t = CAM.stream.getAudioTracks()[0]; t && t.dispatchEvent(new Event('mute')); CAM.stream.getVideoTracks()[0].dispatchEvent(new Event('mute')); });
  await page.waitForTimeout(400);
  check('    and a muted track (a call, a notification) does not stop it', await page.evaluate(() => CAM.step === 'recording' && CAM.rec.state === 'recording'));
  await page.locator('#camgo').click();
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 8000}).catch(() => {});
  await page.waitForTimeout(500);
  check('    then stopping keeps the whole clip, and the camera is off',
    await page.evaluate(() => !!recorded && recorded.size > 2048) && await liveTracks(page) === '', await liveTracks(page));

  // An iPhone that was locked hands a clip over late. It used to be given up on after four
  // seconds and thrown away ("Saving…", then nothing); now it is waited for.
  await page.evaluate(() => { recorded = null; openCam(); });
  await camReady(page);
  await page.locator('#camgo').click();
  await page.waitForTimeout(1500);
  await page.evaluate(() => { const r = CAM.rec, stop = r.stop.bind(r); r.stop = () => setTimeout(stop, 6000); });
  await page.locator('#camgo').click();
  await page.waitForTimeout(4500);
  const slow = await page.evaluate(() => ({step: CAM.step, open: $('#cam').open}));
  check('  a clip that is slow to come back is waited for, not thrown away', slow.step === 'saving' && slow.open, JSON.stringify(slow));
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 12000}).catch(() => {});
  await page.waitForTimeout(500);
  check('    and lands on the form when it does', await page.evaluate(() => !!recorded && recorded.size > 2048));

  // Put away while just looking: off while away, back on by itself on the way back.
  await page.evaluate(() => openCam());
  await camReady(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(300);
  const away = await liveTracks(page);
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  const back = await camReady(page);
  check('  put away while open, the camera is off until the app is back, then on again by itself', away === '' && back
    && await page.evaluate(() => $('#cam').open), away);
  await page.evaluate(() => camX());
  await page.waitForTimeout(300);
  check('  with nothing said about any of it', alerts.length === 0, alerts.join(' | '));
});

// A camera that will not start says why and offers the phone's own — never a dead end.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('no'), {name: 'NotAllowedError'})); });
  await openForm(page);
  await page.waitForTimeout(300);
  await page.evaluate(() => openCam());
  await page.waitForTimeout(600);
  const why = await page.evaluate(() => ({shown: !$('#camwhy').hidden, text: $('#camwhy').innerText, go: document.querySelector('#camgo').disabled}));
  check('a camera that is not allowed says so, in words', why.shown && /allowed/i.test(why.text) && why.go, JSON.stringify(why));
  const [fc] = await Promise.all([page.waitForEvent('filechooser', {timeout: 3000}).catch(() => null),
    page.locator('#camwhy button:has-text("phone")').click()]);
  check('  and the phone\'s own camera is a tap away', !!fc && !(await page.evaluate(() => $('#cam').open)));
  if (fc) await fc.setFiles([]).catch(() => {});

  // No camera API at all: straight to the phone's camera.
  await page.evaluate(() => { Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: undefined}); });
  const [fc2] = await Promise.all([page.waitForEvent('filechooser', {timeout: 3000}).catch(() => null), page.evaluate(() => openCam())]);
  check('  and a browser with no camera of its own goes straight to the phone\'s', !!fc2 && !(await page.evaluate(() => $('#cam').open)));
  if (fc2) await fc2.setFiles([]).catch(() => {});
});

// A story stops itself at ten seconds; a profile picture is a picture of you, then framed.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await camSpy(page);
  await page.evaluate(() => openCam('story'));
  await camReady(page);
  await page.locator('#camgo').click();
  await page.waitForTimeout(4000);
  check('a story clip counts down to its ten seconds', /\/ 0:10/.test(await page.locator('#camclock').innerText()));
  await page.waitForFunction(() => !$('#cam').open, null, {timeout: 12000}).catch(() => {});
  await page.waitForTimeout(1500);
  const st = await page.evaluate(() => ({open: $('#cam').open, draft: S.draft && S.draft.kind}));
  check('  and stops itself there, into the story', !st.open && st.draft === 'video', JSON.stringify(st));
  check('  with the camera off', await liveTracks(page) === '');
  await page.evaluate(() => closeDraft());

  await page.evaluate(() => avatarCam());
  await camReady(page);
  const av = await page.evaluate(() => ({mode: CAM.mode, modes: $('#cammodes').hidden, dual: $('#camdual').hidden, facing: CAM.facing,
    mic: self.__asks.at(-1).audio}));
  check('a profile picture opens on you, for a picture, and nothing else', av.mode === 'photo' && av.modes && av.dual && av.facing === 'user' && !av.mic,
    JSON.stringify(av));
  await page.locator('#camgo').click();
  await page.waitForTimeout(1200);
  check('  and goes on to be framed', await page.evaluate(() => $('#crop').open && !$('#cam').open));
  check('  with the camera off', await liveTracks(page) === '');
  check('  with nothing said about any of it', alerts.length === 0, alerts.join(' | '));
});

// ---- the phone's own camera, behind Quota's
// Quota's camera falls back to the camera app the phone already has, with `capture` on a
// file input, wherever its own cannot run. What can be checked here is that the right
// camera is asked for, and that what comes back is treated as a take.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await openForm(page);
  await page.waitForTimeout(300);
  check('posting offers to record', await page.locator('button:has-text("Record")').count() > 0);
  check('  and nothing else — the roll is not an option', await page.locator('#dlg button:has-text("Upload")').count() === 0);

  // Tapping Record really does open the chooser — on a phone that is the camera app, and
  // it is consumed here because a chooser nobody answers holds the browser open behind it.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.evaluate(() => phoneCam()),
  ]);
  await chooser.setFiles([]).catch(() => {});
  const asked = await page.evaluate(() => { const i = $('#camin');
    return {capture: i.getAttribute('capture'), accept: i.accept, camFor}; });
  check('  Record asks the phone for its camera', !!chooser && asked.capture === 'user', JSON.stringify(asked));
  check('    facing you, in video, so an iPhone does not open in Photo mode',
    asked.capture === 'user' && asked.accept === 'video/*', JSON.stringify(asked));

  // Backing out of the camera without taking anything is the common case, and it has to be
  // nothing happening — not an empty take carried back to the sheet.
  await page.evaluate(() => camPicked({files: [], value: ''}));
  check('  backing out of it leaves nothing behind', await page.evaluate(() => recorded === null));

  const line = await page.evaluate(async () => {
    const f = new File([new Uint8Array(3 * 1048576)], 'IMG_0001.mov', {type: 'video/quicktime'});
    await camPicked({files: [f], value: ''});
    return {has: !!recorded, name: recorded && recorded.name, text: $('#vsize').textContent};
  });
  check('  and a clip that comes back is the take', line.has && /IMG_0001/.test(line.name), JSON.stringify(line));
  // Its size is only said when it will not go: a clip that fits needs no sentence about it.
  check('    with no size line for a take that fits', line.text === '' && await page.locator('#vsize').isHidden(), line.text);
  // The old camera recorded at the size we asked for and said so, to skip the re-encode.
  // The phone records at whatever it is set to, which can be 4K, so it must not say so.
  check('    and never marked as already the right size',
    await page.evaluate(() => !recorded.fromCamera));
});

// A take exists only on the form until Post, and the form is easy to lose: the phone turns
// sideways, iOS reloads an app back from the camera, a thumb catches the backdrop. The take
// is kept on the phone, comes back with the app, and is only thrown away when asked.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    camAt = Date.now();
    await camPicked({files: [new File([new Uint8Array(4096)], 'keep.mp4', {type: 'video/mp4'})], value: ''});
    const a = $('#dlg form').amount; a.value = '25'; a.dispatchEvent(new Event('input', {bubbles: true}));
  });
  await page.waitForTimeout(700);
  await page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await settle(page);
  await page.waitForTimeout(800);
  const back = await page.evaluate(() => ({open: $('#dlg').open, size: recorded && recorded.size,
    amount: $('#dlg form') && $('#dlg form').amount.value, kept: !!$('#kept') && !$('#kept').hidden,
    shown: !!document.querySelector('#takeprev video')}));
  check('a take nobody posted comes back with the app, on the form',
    back.open && back.size === 4096 && back.shown, JSON.stringify(back));
  check('  with what was typed beside it, and a word that it was kept', back.amount === '25' && back.kept, JSON.stringify(back));

  // Changing the group is not a new form, and must not cost the take.
  const kept = await page.evaluate(() => { submitDlg(postFor, 1); return {size: recorded && recorded.size, shown: !!document.querySelector('#takeprev video')}; });
  check('  picking another group keeps it', kept.size === 4096 && kept.shown, JSON.stringify(kept));

  // ✕ asks; the test's dialogs say no, so it stays. (There is no Cancel on the Post screen.)
  const said = [];
  page.on('dialog', d => said.push(d.message()));
  await page.locator('#dlg .dlgx').click();
  await page.waitForTimeout(400);
  check('  putting the form away asks before the take goes',
    said.some(m => /Leave without posting\?/.test(m)) && await page.evaluate(() => $('#dlg').open && !!recorded), JSON.stringify(said));
  // Our own three answers: Save as draft, Discard, Keep editing. Discard is what lets it go,
  // from the phone as well as the form.
  await page.evaluate(() => { self.__realAsk = true; });
  await page.locator('#dlg .dlgx').click();
  await page.waitForTimeout(300);
  const btns = await page.locator('#ask[open] .col button').allInnerTexts();
  check('  with Save as draft, Discard and Keep editing', btns.join('|') === 'Save as draft|Discard|Keep editing', JSON.stringify(btns));
  await page.locator('#ask .col button', { hasText: 'Discard' }).click();
  await page.evaluate(() => { self.__realAsk = false; });
  await page.waitForTimeout(500);
  check('  and saying yes throws it away for good',
    await page.evaluate(async () => !$('#dlg').open && recorded === null && !(await keptTake())));
});

// Drafts: a take put aside for later today, only on this phone. Draft keeps the whole form,
// the feed and the profile say one is waiting, the list says how long is left, opening one
// is the form again, and posting it is a normal post that then lets the draft go.
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  uploadReply = { status: 200, body: '{}', hold: null };
  await openForm(page);
  await page.evaluate(async () => {
    camAt = Date.now();
    await camPicked({files: [new File([new Uint8Array(4096)], 'draft.mp4', {type: 'video/mp4'})], value: ''});
    composeExtras.push(xItem(new File([new Uint8Array(2000)], 'x.jpg', {type: 'image/jpeg'}), 'photo')); paintStrip();
    const f = $('#dlg form'); f.amount.value = '25'; f.amount.dataset.typed = '1'; f.caption.value = 'later';
  });
  check('the Post screen has Draft beside Post', await page.locator('#dlg .postbar .draftbtn').count() === 1
    && await page.locator('#dlg .postbar .postbtn').count() === 1);
  await page.locator('#dlg .postbar .draftbtn').click();
  await page.waitForFunction(() => DRAFTS.length === 1 && !$('#dlg').open, null, { timeout: 4000 }).catch(() => {});
  const saved = await page.evaluate(async () => ({open: $('#dlg').open, rec: recorded, n: DRAFTS.length, toast: $('#toast').textContent,
    kept: !!(await keptTake()), d: DRAFTS[0] && {amount: DRAFTS[0].amount, caption: DRAFTS[0].caption, x: DRAFTS[0].extras.length,
      left: DRAFTS[0].expiresAt - Date.now(), day: DRAFTS[0].day === today()}}));
  check('  Draft keeps it on the phone, closes the sheet and says so', !saved.open && saved.rec === null && saved.n === 1
    && saved.toast === 'Saved to Drafts' && !saved.kept, JSON.stringify(saved));
  check('    with what was typed, its extra, and until midnight today', saved.d && saved.d.amount === '25' && saved.d.caption === 'later'
    && saved.d.x === 1 && saved.d.day && saved.d.left > 0 && saved.d.left <= 864e5, JSON.stringify(saved.d));
  check('  the feed says one is waiting', /1 draft to post before midnight/.test(await page.locator('#app .draftrow').innerText().catch(() => '')));
  await page.evaluate(() => openDrafts());
  await page.waitForTimeout(300);
  check('  the Drafts page lists it, with the time left', await page.locator('#app .drow').count() === 1
    && /25/.test(await page.locator('#app .drow').innerText()) && /left/.test(await page.locator('#app .drow').innerText())
    && /Posts 1/.test(await page.locator('#app .dchips').innerText()));
  await page.locator('#app .drow .dtx').click();
  await page.waitForFunction(() => $('#dlg').open && !!recorded, null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  const back = await page.evaluate(() => ({size: recorded && recorded.size, amount: $('#dlg form').amount.value,
    caption: $('#dlg form').caption.value, x: composeExtras.length, d: composeDraft}));
  check('  tapping it is the form again, as it was left', back.size === 4096 && back.amount === '25' && back.caption === 'later'
    && back.x === 1 && !!back.d, JSON.stringify(back));
  await page.locator('#dlg textarea[name=caption]').fill('now');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !$('#dlg').open && $('#sendbar').hidden && !DRAFTS.length, null, { timeout: 20000 }).catch(() => {});
  const row = await page.evaluate(() => self.__posts.at(-1));
  check('  posting it is a normal post, with the change', row && row.caption === 'now' && row.amount === 25, JSON.stringify(row));
  check('    and the draft is gone after', await page.evaluate(() => DRAFTS.length === 0 && !document.querySelector('#app .drow')));
  // A draft whose midnight has passed is gone the next time anything looks.
  await page.evaluate(async () => {
    await draftTx('readwrite', st => { st.put({id: 'old', uid: me().id, kind: 'post', file: new Blob([new Uint8Array(10)]), recordedAt: Date.now() - 2 * 864e5,
      day: '2000-01-01', expiresAt: Date.now() - 864e5, savedAt: 1}); });
    await refreshDrafts();
  });
  check('  one past its midnight is thrown out', await page.evaluate(async () => DRAFTS.length === 0 && !(await draftTx('readonly', st => st.get('old')))));
  // A story: ✕ asks, and Save as draft keeps it for the circle in the stories row.
  await page.evaluate(() => { closeSub(); newStory({kind: 'text', body: 'hello'}); self.__realAsk = true; });
  await page.locator('#make .x').click();
  await page.waitForTimeout(300);
  const sb = await page.locator('#ask[open] .col button').allInnerTexts();
  check('a story being made asks on ✕: Save as draft, Delete story, Keep editing',
    sb.join('|') === 'Save as draft|Delete story|Keep editing' && /Delete this story\?/.test(await page.locator('#ask h2').innerText()), JSON.stringify(sb));
  await page.locator('#ask .col button', { hasText: 'Save as draft' }).click();
  await page.evaluate(() => { self.__realAsk = false; });
  await page.waitForFunction(() => DRAFTS.length === 1, null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  check('  and the stories row has a Draft circle for it', await page.locator('#app .stories .sdraft').count() === 1
    && (await page.locator('#app .stories .sdraft .cnt').innerText()) === '1');
  await page.locator('#app .stories .sdraft').click();
  await page.waitForFunction(() => !!S.draft, null, { timeout: 4000 }).catch(() => {});
  check('    which opens it where it was left', await page.evaluate(() => !!S.draft && S.draft.body === 'hello' && !!S.draft.fromDraft));
  await page.evaluate(() => closeDraft());
  await page.evaluate(() => logout());
  await page.waitForTimeout(300);
  check('signing out clears them from the phone', await page.evaluate(() => DRAFTS.length === 0));
});

// The phone dims thirty seconds into a recording and then locks, taking the take with it.
// Whether a wake lock survives the camera sheet is the phone's business and cannot be
// settled here — what can is that one is asked for on the way in and let go of on the way
// back, because a lock nobody releases is a phone that never sleeps.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => {
    self.__wake = {asked: 0, released: 0};
    Object.defineProperty(navigator, 'wakeLock', {configurable: true, value: {
      request: async () => { self.__wake.asked++; return {release: async () => { self.__wake.released++; }}; },
    }});
  });
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.evaluate(() => phoneCam())]);
  await page.waitForTimeout(150);
  check('opening the camera asks the phone to stay awake',
    await page.evaluate(() => self.__wake.asked) === 1, JSON.stringify(await page.evaluate(() => self.__wake)));
  // Checked before the chooser is answered, because answering it is the thing that ends the
  // camera — the lock has to still be held while it is genuinely still up.
  check('  and it is still held while the camera is up',
    await page.evaluate(() => self.__wake.released) === 0, JSON.stringify(await page.evaluate(() => self.__wake)));
  await fc.setFiles([]).catch(() => {});

  await page.evaluate(() => camPicked({files: [new File([new Uint8Array(2048)], 'c.mp4', {type: 'video/mp4'})], value: ''}));
  await page.waitForTimeout(150);
  check('  and let go of once the take is back',
    await page.evaluate(() => self.__wake.released) === 1, JSON.stringify(await page.evaluate(() => self.__wake)));

  // Backing out of the camera does not always report a change, so coming back to the app
  // has to be enough on its own.
  await page.evaluate(async () => { await holdWake(); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(150);
  check('  and let go of on the way back even when nothing was taken',
    await page.evaluate(() => self.__wake.released) === 2, JSON.stringify(await page.evaluate(() => self.__wake)));
  check('    leaving nothing holding the screen on',
    await page.evaluate(() => wake === null));
});

// A profile picture is of you, so it opens the other way round and will not take a video —
// in the phone's camera too, where that is the one used.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const [pick] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.evaluate(() => phoneCam('avatar')),
  ]);
  await pick.setFiles([]).catch(() => {});
  const a = await page.evaluate(() => { const i = $('#camin');
    return {capture: i.getAttribute('capture'), accept: i.accept}; });
  check('a profile picture opens the camera facing you', a.capture === 'user', JSON.stringify(a));
  check('  and asks for a picture, not a clip', a.accept === 'image/*', JSON.stringify(a));
});

// Proof has no time limit: a long clip is kept, not turned away (it is squeezed to fit
// when it is sent).
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await openForm(page);
  await page.waitForTimeout(300);
  const said = [];
  page.on('dialog', d => said.push(d.message()));   // withPage dismisses it; this only listens
  await page.evaluate(async () => {
    self.clipSecs = async () => 400;       // what a long clip reads back as
    camAt = Date.now();                    // this case is about the length, not the origin
    await camPicked({files: [new File([new Uint8Array(1024)], 'long.mp4', {type: 'video/mp4'})], value: ''});
  });
  await page.waitForTimeout(200);
  check('a long clip is not turned away', !said.some(m => /seconds/.test(m)), JSON.stringify(said));
  check('  and is kept as the take', await page.evaluate(() => recorded !== null));
});

// A story is ten seconds, however the file got here — taken on the phone or picked off it.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const said = [];
  page.on('dialog', d => said.push(d.message()));   // withPage dismisses it; this only listens
  await page.evaluate(async () => {
    self.clipSecs = async () => 30;
    camFor = 'story';
    await camPicked({files: [new File([new Uint8Array(1024)], 's.mp4', {type: 'video/mp4'})], value: ''});
  });
  await page.waitForTimeout(300);
  check('a story clip over ten seconds is turned away too', said.some(m => /A story can be 10/.test(m)), JSON.stringify(said));
  check('  and opens no composer for it', await page.evaluate(() => !S.draft));
});

// ---- one bad row must not take the app down
// render() runs in runLoad's finally, so a view that throws escapes the whole load: the
// splash stays up, and Retry does exactly the same thing again. Nothing that comes out of
// the database is allowed to get that far.
await withPage({ ...SIGNED_IN, badRows: true }, async page => {
  await settle(page);
  const app = await page.innerHTML('#app');
  check('a null jsonb column still loads the app', !app.includes('splash') && !app.includes('not right'),
    app.slice(0, 200));
  check('  and the feed is the real one, not a fallback', await page.isVisible('.hdr') && await page.isVisible('#bar'));
  check('  with no error bar', await page.isHidden('#err'));
});

// And if a screen still manages to throw, it says so and leaves the rest usable.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  // If the guard is not there this throw comes straight back out, so it is caught here
  // rather than taking the whole run with it: the checks below are what should report it.
  await page.evaluate(() => { self.feedView = () => { throw new Error('boom'); }; go('feed'); }).catch(() => {});
  await page.waitForTimeout(300);
  check('a screen that cannot be drawn says so instead of freezing',
    /something's off/i.test(await page.innerText('#app')) && !(await page.innerText('#app') + await page.innerText('#err')).includes('boom'),
    await page.innerText('#app'));
  check('  and the other tabs still work', await page.isVisible('#bar'));
  await page.evaluate(() => go('groups'));
  await page.waitForTimeout(300);
  check('  going to one of them gets there', /join a group/i.test(await page.innerText('#app')),
    (await page.innerText('#app')).slice(0, 200));
});

// A fault on somebody's own phone is only fixable if they can hand over what it said.
await withPage({ ...SIGNED_IN, queryError: 'boom' }, async (page, alerts) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await settle(page);
  check('a failed load says so, without the machine\'s words', /couldn't load/i.test(await page.innerText('#err'))
    && !(await page.innerText('#err')).includes('boom'), await page.innerText('#err'));
  await page.locator('#err button:has-text("Copy")').click();
  await page.waitForTimeout(200);
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check('  and the whole thing can be copied out', /boom/.test(copied) && /quota-v/.test(copied) && /Mozilla/.test(copied),
    JSON.stringify(copied));
  check('  including where it happened', copied.split('\n').length > 3, JSON.stringify(copied));
  check('  and the build is at the foot of settings', await page.evaluate(() => {
    S.me = S.me || {username: 'ari'}; go('profile'); openSettings();
    return $('#app').innerText.includes(BUILD);
  }));
});

// A clip that agreed to play and then sat there black — no picture, no error — used to stay
// that way. Now it gets a few seconds to show it is moving; if it is not, and nothing is
// arriving, the other clips let go, it gets a fresh link and starts again, twice, and then
// it says so with Retry rather than staying a black box.
await withPage({ ...SIGNED_IN, manyPosts: 3 }, async page => {
  await settle(page);
  await page.route('https://2e62071aa4f6cc2f85570623ec6fed5c.r2.cloudflarestorage.com/quota-proof/stall/**', () => {});      // asked for, never answered
  const before = await page.evaluate(() => {
    self.__fresh = 0;
    self.freshUrl = async () => { self.__fresh++; return 'https://2e62071aa4f6cc2f85570623ec6fed5c.r2.cloudflarestorage.com/quota-proof/stall/clip.mp4?' + self.__fresh; };
    const vs = [...document.querySelectorAll('#app .reel video.proof')], v = vs[0];
    vs.slice(1).forEach(o => { o.dataset.go = '1'; o.src = 'https://2e62071aa4f6cc2f85570623ec6fed5c.r2.cloudflarestorage.com/quota-proof/stall/other.mp4'; });
    v.removeAttribute('src'); v.dataset.src = 'https://2e62071aa4f6cc2f85570623ec6fed5c.r2.cloudflarestorage.com/quota-proof/stall/clip.mp4';
    v.closest('.reel').classList.remove('bust');
    playClip(v, +v.closest('[data-post]').dataset.post);
    return vs.length;
  });
  await page.waitForTimeout(6800);
  const one = await page.evaluate(() => {
    const vs = [...document.querySelectorAll('#app .reel video.proof')];
    return {fresh: self.__fresh, src: vs[0].getAttribute('src'), others: vs.slice(1).filter(o => o.getAttribute('src')).length};
  });
  check('a clip that is asked to play and never moves is started again on a fresh link',
    one.fresh === 1 && /\?1$/.test(one.src || ''), JSON.stringify(one));
  check('  and every other clip lets go of what it was holding', before > 1 && one.others === 0, JSON.stringify(one));
  await page.waitForTimeout(13000);
  const end = await page.evaluate(() => {
    const r = document.querySelector('#app .reel video.proof').closest('.reel');
    return {fresh: self.__fresh, bust: r.classList.contains('bust'), msg: r.querySelector('.bust p').textContent};
  });
  check('  twice, and then it says so with Retry instead of staying black',
    end.fresh === 2 && end.bust && /Retry/.test(end.msg), JSON.stringify(end));
});

// A phone short of decoders freezes a clip's picture and lets its sound run on. So one clip
// plays at a time, the rest hold nothing, and a story or a post that is put away lets go.
await withPage({ ...SIGNED_IN, manyPosts: 3 }, async page => {
  await settle(page);
  const clip = await realClip(page);
  const r = await page.evaluate(async u => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const [a, b] = [...document.querySelectorAll('#app .reel video.proof')];
    for (const v of [a, b]) { v.removeAttribute('src'); v.dataset.src = u; v.muted = v.loop = true; v.closest('.reel').classList.remove('bust'); }
    const tap = v => playClip(v, +v.closest('[data-post]').dataset.post);
    tap(a); await wait(300);
    const first = !a.paused;
    tap(b); await wait(300);
    const out = {first, second: !b.paused, held: !!a.getAttribute('src'), looks: a.closest('.reel').className};
    tap(a); await wait(300);
    out.again = !a.paused && !b.getAttribute('src');
    const put = (box, shut) => { box.innerHTML = `<video src="${u}"></video>`; const v = box.firstChild; shut(); return !v.getAttribute('src'); };
    out.story = put($('#story'), closeStory);
    out.one = put($('#one'), closePost);
    return out;
  }, clip);
  check('starting a second clip stops the first and frees what it held', r.first && r.second && !r.held && !/playing|started/.test(r.looks), JSON.stringify(r));
  check('  and the first plays again when it is tapped', r.again, JSON.stringify(r));
  check('  and a story or a post put away lets go of its clip', r.story && r.one, JSON.stringify(r));
});

// A phone keeps only a handful of <video> elements loaded at once. A feed that hands a
// source to every post at once spends that budget on clips nobody is looking at, and the
// ones further down come up black — "sometimes someone else's video doesn't work".
await withPage({ ...SIGNED_IN, manyPosts: 12 }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  // Every post gets a clip the browser can really play, so what is being watched here is
  // the feed's decision about which ones to load, not a URL that was never a video.
  const clip = await realClip(page);
  await page.evaluate(u => {
    document.querySelectorAll('.reel video').forEach(v => { v.removeAttribute('src'); v.dataset.src = u; v.load(); });
    document.querySelectorAll('.reel').forEach(r => r.classList.remove('bust'));
    watchClips();
  }, clip);
  await page.waitForTimeout(600);
  const n = await page.locator('.reel video').count();
  const loaded = () => page.locator('.reel video[src]').count();
  check('the feed has more clips than fit on a screen', n >= 12, `${n} clips`);
  check('  and none of them is given a source until somebody taps it', await loaded() === 0, `${await loaded()} of ${n} loaded`);
  await page.locator('.reel video').first().click();
  await page.waitForTimeout(300);
  check('  tapping one gives that one its source', await page.locator('.reel video').first().getAttribute('src') !== null);
  check('    and only that one', await loaded() === 1, `${await loaded()} loaded`);
  await page.evaluate(() => document.querySelector('.reel video').pause());

  await page.locator('.reel').last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  check('  scrolling down past the rest loads none of them',
    await page.locator('.reel video').last().getAttribute('src') === null);
  check('  and lets go of the one you left',
    await page.locator('.reel video').first().getAttribute('src') === null,
    `${await loaded()} of ${n} still loaded`);
  // Every one of them watched: the ones near the screen hold on to their source, so going
  // back to one is instant — but never more of them than a phone can keep decoded.
  await page.evaluate(() => { document.querySelectorAll('.reel video').forEach(v => { v.dataset.go = '1'; }); watchClips(); });
  await page.waitForTimeout(600);
  // Near enough was the only rule, and it is not enough on its own: a phone keeps a handful
  // of videos decoded at once, and past that they come up black, freeze with the sound
  // still running, and in the end the page is killed for memory. 150% of a screen either
  // way covers a lot of a grid three tiles across.
  check('  and never more than a handful at once, however many are near',
    await loaded() <= await page.evaluate(() => MAX_CLIPS),
    `${await loaded()} loaded, budget ${await page.evaluate(() => MAX_CLIPS)}`);
});

// A budget that only counts the feed is not a budget: a story covers the screen and brings
// its own clips, so six behind it plus its own is over the line — and what that looks like
// is a video that plays for a few seconds and then freezes with the sound carrying on.
await withPage({ ...NO_WHEEL, manyPosts: 12 }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  await page.waitForTimeout(600);
  // Scrolled to, so there is genuinely a clip in view: a reel sitting below the fold holds
  // no source to give back, and a test that never had one proves nothing about handing them
  // back — it just agrees that nothing is nothing.
  await page.locator('#app .reel').nth(1).scrollIntoViewIfNeeded();
  // Watched, so each has asked for its source: a clip nobody tapped holds nothing to give back.
  await page.evaluate(() => { document.querySelectorAll('#app .reel video').forEach(v => { v.dataset.go = '1'; }); watchClips(); });
  await page.waitForTimeout(700);
  const loaded = () => page.locator('#app .reel video[src]').count();
  check('the feed holds clips while it is the thing on screen', await loaded() > 0, `${await loaded()} loaded`);

  // One of them playing, because that is the case the budget used to refuse to touch — and
  // behind a cover it is the one that must go, not the one to leave alone.
  await page.evaluate(async () => {
    const v = document.querySelector('#app .reel video[src]');
    if (v) { v.muted = true; try { await v.play(); } catch (e) {} }
  });
  await page.waitForTimeout(200);

  await page.evaluate(() => {
    S.stories = [{id: 70, u: 'u2', kind: 'text', body: 'up early', ts: Date.now() - 36e5, style: {}}];
    S.seen = [];
    openStory('u2');
  });
  await page.waitForTimeout(400);
  check('  opening a story gives every one of them back',
    await loaded() === 0, `${await loaded()} still holding a decoder behind the story`);
  check('    including one that was playing, which is the sound that carried on',
    await page.evaluate(() => [...document.querySelectorAll('#app .reel video')].every(v => v.paused)));

  await page.evaluate(() => closeStory());
  await page.waitForTimeout(700);
  check('  and closing it hands them back to the feed', await loaded() > 0, `${await loaded()} loaded again`);
  check('    still inside the budget',
    await loaded() <= await page.evaluate(() => MAX_CLIPS), `${await loaded()} loaded`);
});

// A clip offered to a story and then thought better of is a whole video held in memory for
// as long as the page lives, which on a phone is how five of them end up costing the app.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const alive = u => page.evaluate(async u => {
    try { const r = await fetch(u); await r.blob(); return true; } catch (e) { return false; }
  }, u);
  const url = await page.evaluate(() => {
    newStory({kind: 'video', file: new File([new Uint8Array(2048)], 'c.mp4', {type: 'video/mp4'}), body: ''});
    return S.draft.url;
  });
  check('a story draft holds its clip while it is open', /^blob:/.test(url) && await alive(url), url);
  // An iPhone shows nothing at all for a video that has never played, so the clip in the
  // editor plays, silently and on a loop, or the draft is a black screen.
  check('  and plays it, looping, rather than showing a still black frame',
    await page.evaluate(() => { const v = document.querySelector('#make video.fill');
      return !!v && v.autoplay && v.loop && /^blob:/.test(v.getAttribute('src') || ''); }));
  check('    with sound, and a speaker to mute it', await page.evaluate(() => {
    const v = document.querySelector('#make video.fill'), b = document.querySelector('#make .snd');
    if (!b) return false;
    const was = v.muted; toggleStorySound(); const now = v.muted; toggleStorySound();
    return now !== was && v.muted === was && b.classList.contains('off') === v.muted; }));
  await page.evaluate(() => closeDraft());
  check('  and hands it back when it is put down', !await alive(url));
});

// The same budget over a profile grid, which is where it actually bites: sixty tiles three
// across, all of them small enough that a great many sit inside the margin at once.
await withPage({ ...NO_WHEEL, manyPosts: 24 }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  // Every post put on the profile, so the grid is as full as it can be.
  await page.evaluate(() => {
    S.pro[S.me.id] = {loading: false, posts: S.posts.map(p => ({...p, userId: S.me.id, onProfile: true}))};
    go('profile');
  });
  await page.waitForTimeout(900);
  const tiles = await page.locator('#app .tile .proof').count();
  check('a full profile grid draws every tile', tiles >= 20, `${tiles} tiles`);
  const live = () => page.locator('#app .tile video[src]').count();
  check('  but only a handful hold a clip at once',
    await live() <= await page.evaluate(() => MAX_CLIPS),
    `${await live()} of ${tiles} loaded`);
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(800);
  check('    and still only a handful after scrolling the length of it',
    await live() <= await page.evaluate(() => MAX_CLIPS),
    `${await live()} of ${tiles} loaded`);
});

// Proof is a clip or a picture, and letting go of one is not the same as letting go of the
// other. This is the fault that was actually reported: a bar across the bottom of a working
// app saying "v.load is not a function", back on every scroll, with no way to clear it.
await withPage({ ...SIGNED_IN, manyPosts: 12, photos: true }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  const shot = page.locator('.reel img.proof').first();
  check('a picture in the feed is an <img>, not a <video>', await shot.count() === 1);
  // A real picture, or it fails to decode, the reel shows its failure, and the observer
  // skips it on purpose — "a hidden element reports as off screen too" — so nothing would
  // ever be let go of and this would pass without touching the thing it is about.
  await page.evaluate(() => {
    const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    document.querySelectorAll('.reel img.proof').forEach(i => {
      i.removeAttribute('src'); i.dataset.src = GIF; delete i.dataset.retried;
    });
    document.querySelectorAll('.reel').forEach(r => r.classList.remove('bust'));
    watchClips();
  });
  await page.waitForTimeout(500);
  check('  and it really is drawn, or nothing below tests anything',
    await page.evaluate(() => document.querySelector('.reel img.proof').getBoundingClientRect().width > 0));
  check('  and is given its source when it is on screen',
    await shot.getAttribute('src') !== null);

  // Scrolling it well off the screen is what used to throw: <img> has no load().
  await page.locator('.reel').last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(700);
  check('  scrolling past it lets go of it without throwing',
    errs.length === 0, errs.join(' | '));
  check('    and puts nothing on the bar', await page.isHidden('#err'),
    await page.isHidden('#err') ? '' : await page.locator('#err span').innerText());
  check('    having really let go of it', await shot.getAttribute('src') === null);

  // And back again, because a picture that is released and never given back is a hole.
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(700);
  check('  and gives it back when you scroll to it again',
    await shot.getAttribute('src') !== null);
  check('    still with nothing on the bar', await page.isHidden('#err'));
});

// ---- clips that will not play
// A signed URL lasts an hour, and a post whose file is gone never gets one at all. Both
// used to render as a black rectangle with a play button that did nothing, which is
// exactly what a slow clip looks like: "sometimes someone else's video doesn't work".
await withPage({ ...SIGNED_IN, noSign: true }, async page => {
  await settle(page);
  const v = page.locator('.post video').first();
  check('a clip with no signed URL is not given a broken source',
    await v.getAttribute('src') === null, JSON.stringify(await v.getAttribute('src')));
  await v.click();
  await page.waitForTimeout(400);
  check('  tapping it asks for a fresh URL rather than doing nothing',
    await page.evaluate(() => self.__resigned) >= 1);
  check('  and plays what comes back', (await v.getAttribute('src') || '').startsWith('data:video/mp4'),
    JSON.stringify(await v.getAttribute('src')));
  // The stub's URL cannot actually decode, so this ends at the honest message. What
  // matters is that it asked once and stopped: a player that re-signs on every error
  // would sit in a loop hammering storage instead.
  await page.waitForTimeout(600);
  check('  and asks only once, however many times it fails',
    await page.evaluate(() => self.__resigned) === 1, `${await page.evaluate(() => self.__resigned)} times`);
});

// When the fresh URL does not help either, it says so instead of staying black.
await withPage({ ...SIGNED_IN, noSign: true, resignFails: true }, async page => {
  await settle(page);
  await page.locator('.post video').first().click();
  await page.waitForTimeout(400);
  check('a clip that cannot be loaded says so', await page.locator('.reel.bust').count() >= 1);
  check('  in words, not a black rectangle', /could not be loaded/.test(await page.locator('.reel .bust p').first().innerText()),
    await page.locator('.reel .bust p').first().innerText());
  check('  and offers to try again', await page.locator('.reel .bust button').first().isVisible());
});

// A codec this device has no decoder for is not something a new URL can fix, and saying
// "could not be loaded" would send people re-tapping forever.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => {
    const v = document.querySelector('.post video');
    Object.defineProperty(v, 'error', {value: {code: 4}, configurable: true});
    clipBust(v, S.posts[0].id, true);
  });
  await page.waitForTimeout(300);
  check('an unplayable format says that, and does not re-sign',
    /format this device cannot play/.test(await page.locator('.reel .bust p').first().innerText())
    && !(await page.evaluate(() => self.__resigned)),
    await page.locator('.reel .bust p').first().innerText());
});

// A post has two pictures in it: the proof, and the face of whoever posted it. Every
// assertion about the proof passed while the avatar was being stretched across the top of
// every post, over the name and the username, so this is about the other one.
await withPage({ ...SIGNED_IN, photos: true }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  await page.evaluate(() => {            // give everyone a face to draw
    Object.values(S.profiles).forEach(u => { u.avatar_path = 'x.png'; });
    render();
  });
  await page.waitForTimeout(300);
  const box = await page.locator('.post .head .av img').first().boundingBox();
  check('the poster\'s face stays the size of a face', box && box.width <= 40 && box.height <= 40,
    JSON.stringify(box));
  const reel = await page.locator('.post .reel').first().boundingBox();
  check('  rather than being stretched over the post', box && reel && box.width < reel.width / 2,
    `${JSON.stringify(box)} in ${JSON.stringify(reel)}`);
  check('  leaving the name and the username where they can be read',
    await page.locator('.post .head .who').first().isVisible()
    && await page.locator('.post .head .when').first().isVisible());
  const top = await page.locator('.post .head').first().innerText();
  check('    and actually saying them', /Ari/.test(top) && /@ari/.test(top), top);

  // The lazy loading is about the proof, not about faces: it takes the src off whatever it
  // is given once that is off screen, and an avatar it was handed would simply vanish.
  check('  and the face is not mistaken for something to unload',
    await page.evaluate(() => ![...document.querySelectorAll('.reel .proof')].some(el => el.closest('.av'))));
  await page.locator('.post').last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(700);
  check('    so it is still there after scrolling',
    await page.locator('.post .head .av img').first().getAttribute('src') !== null);
});

// ---- liking, and comments in a sheet of their own
// Under the clip and straight above the replies, so liking a post and answering it are
// the same gesture in the same place. The count moves the instant it is tapped rather
// than after a round trip.
await withPage(SIGNED_IN, async (page, alerts) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  // Somebody else's: on your own post the heart shows who liked it instead.
  await page.evaluate(() => { S.posts[0].userId = 'u2'; render(); });
  const heart = page.locator('.post .acts .lk').first();
  const count = page.locator('.post .acts .lkn').first();
  const bubble = page.locator('.post .acts .cc').first();
  check('a post can be liked', await heart.count() === 1);
  await page.evaluate(() => { self.__v0 = document.querySelector('.post video'); });
  check('  from under the clip, not over it', await page.evaluate(() => {
    const r = document.querySelector('.post .acts'), reel = document.querySelector('.post .reel');
    if (!r || !reel) return false;
    const a = r.getBoundingClientRect(), b = reel.getBoundingClientRect();
    return a.top >= b.bottom - 1;
  }));
  check('    and the replies sit under that again', await page.evaluate(() => {
    const acts = document.querySelector('.post .acts'), cm = document.querySelector('.post .cmts');
    return !!acts && !!cm && acts.compareDocumentPosition(cm) === Node.DOCUMENT_POSITION_FOLLOWING;
  }));
  // A blank where a number goes reads as something still loading. Zero is a number.
  check('  a post nobody has liked says nought, rather than nothing',
    (await count.innerText()).trim() === '0', await count.innerText());
  check('    and so does its comment count', /^0 comments$/.test((await bubble.innerText()).trim()),
    await bubble.innerText());

  // Nothing of the clip has loaded — nobody has tapped it — and the post is as reachable as
  // one that is playing.
  check('  and reachable on a post whose clip has not loaded',
    await page.locator('.post .reel').count() > 0 && await page.locator('.post .reel video[src]').count() === 0);
  await heart.click({ timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(200);
  check('  tapping it counts at once', (await count.innerText()).trim() === '1');
  check('    and the clip is the same element it was, not a fresh black one',
    await page.evaluate(() => document.querySelector('.post video') === self.__v0));
  check('    and says it was you', await heart.evaluate(b => b.classList.contains('on')));
  check('    with the like really sent', (await page.evaluate(() => self.__likes)).length === 1,
    JSON.stringify(await page.evaluate(() => self.__likes)));

  await heart.click({ timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(200);
  check('  and again takes it back', (await count.innerText()).trim() === '0'
    && !await heart.evaluate(b => b.classList.contains('on'))
    && (await page.evaluate(() => self.__likes)).length === 0,
    (await count.innerText()).trim());

  // Two quick taps on the clip itself are a like, and two more take it back. Clicked from
  // the page rather than by mouse, because this post's clip is showing its failure card,
  // and what is being checked is what the clip does with a pair of taps.
  const pair = () => page.evaluate(() => { const v = document.querySelector('.post video.proof'); v._tapAt = 0; v.click(); v.click(); });
  await pair(); await page.waitForTimeout(150);
  check('  two quick taps on the clip like it', (await count.innerText()).trim() === '1'
    && await heart.evaluate(b => b.classList.contains('on')) && (await page.evaluate(() => self.__likes)).length === 1,
    (await count.innerText()).trim());
  check('    with a heart over the clip to say so', await page.locator('.post .reel .burst:not(.off)').count() === 1);
  await pair(); await page.waitForTimeout(150);
  check('    and two more take it back', (await count.innerText()).trim() === '0'
    && (await page.evaluate(() => self.__likes)).length === 0);
  await page.evaluate(() => { const v = document.querySelector('.post video.proof'); v._tapAt = 0; v.click(); });
  await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('.post video.proof').click());
  await page.waitForTimeout(150);
  check('    but two slow taps are just two taps', (await count.innerText()).trim() === '0');

  // A big count is shortened the way counts are shortened everywhere, so five digits do
  // not walk across the clip.
  await page.evaluate(() => { S.posts[0].userId = 'u1'; render(); });
  const shown = await page.evaluate(() => {
    const id = S.posts[0].id;
    const put = n => { S.likes = Array.from({length: n}, (_, i) => ({p: id, u: 'x' + i})); render();
      return document.querySelector('.post .acts .lkn b').textContent; };
    const out = {a: put(999), b: put(1000), c: put(1200), d: put(15400), e: put(2400000)};
    S.likes = []; render(); return out;
  });
  check('  a big count is shortened', JSON.stringify(shown) ===
    JSON.stringify({a: '999', b: '1K', c: '1.2K', d: '15K', e: '2.4M'}), JSON.stringify(shown));

  // Comments sit under the post again, with a box that is always ready: on a post you are
  // already looking at, the thing to say is the thing in front of you.
  check('the replies are under the post, not behind a sheet', await page.locator('.post .cmts').count() > 0);
  check('  with somewhere to type already there', await page.locator('.post .cin [name=body]').count() > 0);
  check('  and nothing to open first', await page.locator('#cmt').count() === 0);
  check('  the caption is under the clip, where it reads',
    await page.locator('.post .cap').first().isVisible());

  const box = page.locator('.post .cin [name=body]').first();
  const send = page.locator('.post form.cin button.primary').first();
  const list = () => page.locator('.post .clist').first().innerText();

  // Held open, so what shows here is what the page put up on its own rather than what came
  // back: a count that waits on the round trip reads as a tap that did nothing.
  await page.evaluate(() => { self.__stall = new Promise(r => { self.__go = r; }); });
  await box.fill('nice one');
  await send.click();
  await page.waitForTimeout(250);
  check('  a comment counts before the write comes back', /^1 comment$/.test((await bubble.innerText()).trim()),
    await bubble.innerText());
  check('    and shows under the post that soon too', /nice one/.test(await list()), await list());
  check('      with nothing to act on until it is really saved',
    await page.locator('.post .clist .creply').count() === 0);
  // The box is emptied before the redraw, not after. render() carries a half-typed reply
  // across a rebuild so a like elsewhere on the page cannot eat it, and a box still
  // holding what it had just sent looked exactly like one being carried across — so it
  // was put straight back, and the comment read as having been typed twice.
  check('      and the box it was typed into is empty again', await box.inputValue() === '',
    JSON.stringify(await box.inputValue()));
  await page.evaluate(() => { const g = self.__go; self.__stall = null; g(); });
  await page.waitForTimeout(900);
  check('  a comment written there stays there', /nice one/.test(await list()), await list());
  check('    and the box is still empty once it has really saved', await box.inputValue() === '',
    JSON.stringify(await box.inputValue()));
  check('    and it can be answered once it is saved', await page.locator('.post .clist .creply').count() === 1);
  check('    with no X on it: deleting is in the menu a hold opens', await page.locator('.post .clist .x').count() === 0);

  await hold(page, page.locator('.post .clist .c').first());
  const opts = await page.locator('.post .clist .reactpick.opts button').allInnerTexts();
  check('  holding your comment offers reply, copy, edit (it is new) and delete, but not like: the heart is right there',
    opts.join('|') === 'Reply|Copy|Edit|Delete', JSON.stringify(opts));
  // Every delete asks first. Saying no leaves it where it was.
  await page.locator('.post .clist .reactpick.opts button:has-text("Delete")').click();
  await page.waitForTimeout(400);
  check('  deleting it asks first, and no keeps it', alerts.includes('Delete this comment?')
    && /^1 comment$/.test((await bubble.innerText()).trim()), JSON.stringify(alerts));
  await page.evaluate(() => { self.confirm = () => true; });
  await hold(page, page.locator('.post .clist .c').first());
  await page.locator('.post .clist .reactpick.opts button:has-text("Delete")').click();
  await page.waitForTimeout(900);
  check('  taking one back drops the count with it', /^0 comments$/.test((await bubble.innerText()).trim()),
    await bubble.innerText());

  // The phone's keyboard has its own emoji key; this is the one in the box, for reaching
  // them without leaving the field.
  check('  the box has an emoji button', await page.locator('.post .cin .emo').count() > 0);
  check('    which is put away until it is asked for', await page.locator('.post .cmts .emoji').first().isHidden());
  await page.locator('.post .cin .emo').first().click();
  await page.waitForTimeout(200);
  check('    and opens a set to pick from', await page.locator('.post .cmts .emoji').first().isVisible()
    && await page.locator('.post .cmts .emoji button').count() >= 10);
  await box.fill('great');
  await page.locator('.post .cmts .emoji button').first().click();
  await page.waitForTimeout(200);
  check('    putting one where the caret was', /great./.test(await box.inputValue()), await box.inputValue());
  // A redraw lands between the tap and the insert often enough to matter: the tray that
  // was tapped is then a branch that has been thrown away, and walking up from it reaches
  // a box nobody can see. It goes into the one on screen.
  await box.fill('again');
  await page.evaluate(() => {
    const t = document.querySelector('.post .cmts .emoji button');
    render();                                        // the whole screen, out from under it
    putEmoji(t, '\u2705');
  });
  await page.waitForTimeout(200);
  check('      even when the screen is redrawn under the tap',
    /again\u2705/.test(await box.inputValue()), await box.inputValue());
  check('      and the tray is still open after a redraw',
    await page.locator('.post .cmts .emoji').first().isVisible());

  // Every post carries its own box and its own tray, so the one you opened is the one that
  // answers — the second post must not have taken the first one's emoji.
  const many = await page.evaluate(() => document.querySelectorAll('.post .cin [name=body]').length);
  if (many > 1) {
    const second = await page.locator('.post .cmts .emoji').nth(1).isHidden();
    check('    and the tray belongs to the post it was opened from', second === true);
  }
});

// The reaction buttons moved off the clip with the like, so the picker has to come up over
// the row it was opened from rather than over the video.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.locator('.post .acts .react').first().click();
  await page.waitForTimeout(200);
  check('the picker opens from the row under the clip', await page.locator('.post .acts .reactpick').count() === 1);
  check('  clear of the clip above it', await page.evaluate(() => {
    const pick = document.querySelector('.reactpick'), reel = document.querySelector('.post .reel');
    if (!pick || !reel) return false;
    return pick.getBoundingClientRect().top >= reel.getBoundingClientRect().top;
  }));
});

// A long run is the point of the app, so it gets stopped for — once, on the day it was
// earned, and never again for the same number.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('nothing is celebrated on an ordinary day', await page.locator('#party').isHidden());

  // 25 days behind today, and today already done: the run is real and it ends now.
  const back = async n => page.evaluate(days => {
    const d = i => { const x = new Date(); x.setDate(x.getDate() - i); return x.toLocaleDateString('en-CA'); };
    S.totals = S.totals.filter(t => t.u !== 'u1');
    for (let i = 0; i < days; i++) S.totals.push({g: 1, u: 'u1', d: d(i), m: 'pushups', n: 50});
    // A run can only be as old as the group it is in, so the group is made old enough to hold it.
    S.groups.forEach(g => { g.created_at = new Date(Date.now() - (days + 5) * 864e5).toISOString(); });
    render();
  }, n);

  await back(25);
  await page.waitForTimeout(200);
  check('twenty-five days is worth stopping for', await page.locator('#party').isVisible());
  check('  and it says which run it is', /25/.test(await page.locator('#party .n').innerText()),
    await page.locator('#party .n').innerText());
  check('  with confetti over it', await page.locator('#party canvas').count() === 1);

  await page.locator('#party button:not(.share)').click();
  await page.waitForTimeout(150);
  check('  it goes away when it is dismissed', await page.locator('#party').isHidden());

  // The same run, drawn again. It must not come back.
  await page.evaluate(() => render());
  await page.waitForTimeout(200);
  check('  and does not come back on the next render', await page.locator('#party').isHidden());
  check('    because the number is written down', await page.evaluate(() => localStorage.milestone) === '25');
  check('      and read back before celebrating anything', await page.evaluate(() => milestoneDue()) === 0);

  // A day that is not a milestone passes without a word.
  await back(26);
  await page.waitForTimeout(200);
  check('  twenty-six is just another day', await page.locator('#party').isHidden());

  // The next one up still lands, and skips the ones never seen rather than queueing them.
  await back(365);
  await page.waitForTimeout(200);
  check('a year lands, and does not walk up through every number below it',
    await page.locator('#party').isVisible()
    && /365/.test(await page.locator('#party .n').innerText()),
    await page.locator('#party .n').innerText().catch(() => '(hidden)'));
  await page.locator('#party button:not(.share)').click();

  // Nothing is celebrated for a run that has not been earned today.
  await page.evaluate(() => {
    const d = i => { const x = new Date(); x.setDate(x.getDate() - i); return x.toLocaleDateString('en-CA'); };
    try { localStorage.removeItem('milestone'); } catch (e) {}
    S.totals = S.totals.filter(t => t.u !== 'u1');
    for (let i = 1; i <= 100; i++) S.totals.push({g: 1, u: 'u1', d: d(i), m: 'pushups', n: 50});
    render();
  });
  await page.waitForTimeout(200);
  check('  and a run with today still owing is not celebrated yet',
    await page.locator('#party').isHidden());
});

// 10 joined the milestones later. Somebody already past it went past it before there was
// anything to celebrate: no confetti on day 17 for a day that was a week ago. A run that
// reaches 10 today is celebrated like any other.
{
  // `fresh` is this phone the first time it runs with 10 on the list, in the same breath as
  // the history, so no render in between can look at the history the stub started with.
  const back = (page, n, fresh = false) => page.evaluate(([days, fresh]) => {
    const d = i => { const x = new Date(); x.setDate(x.getDate() - i); return x.toLocaleDateString('en-CA'); };
    if (fresh) try { localStorage.removeItem('milestone'); localStorage.removeItem('milestone10'); } catch (e) {}
    S.totals = S.totals.filter(t => t.u !== 'u1');
    for (let i = 0; i < days; i++) S.totals.push({g: 1, u: 'u1', d: d(i), m: 'pushups', n: 50});
    S.groups.forEach(g => { g.created_at = new Date(Date.now() - (days + 5) * 864e5).toISOString(); });
    render();
  }, [n, fresh]);
  await withPage(SIGNED_IN, async page => {
    await settle(page);
    await back(page, 17, true);
    await page.waitForTimeout(200);
    check('a run already past 10 when 10 arrived gets no confetti for it', await page.locator('#party').isHidden());
    check('  because the 10 is written down as seen', await page.evaluate(() => localStorage.milestone) === '10');
    await back(page, 18);
    await page.waitForTimeout(200);
    check('  and it stays quiet the day after', await page.locator('#party').isHidden());
    await back(page, 25);
    await page.waitForTimeout(200);
    check('  while the next one up, 25, still lands', await page.locator('#party').isVisible()
      && /25/.test(await page.locator('#party .n').innerText()));
  });
  await withPage(SIGNED_IN, async page => {
    await settle(page);
    await back(page, 10, true);
    await page.waitForTimeout(200);
    check('a run that reaches 10 today is celebrated', await page.locator('#party').isVisible()
      && /10/.test(await page.locator('#party .n').innerText()),
      await page.locator('#party .n').innerText().catch(() => '(hidden)'));
    await page.locator('#party button:not(.share)').click();
    await back(page, 11);
    await page.waitForTimeout(200);
    check('  once', await page.locator('#party').isHidden());
  });
}

// ---- signing up with an email, and finishing the account afterwards
// Signing up is an address and a password. The email carries a code rather than a link:
// on iPhone a link opens in Safari, not in the app on the home screen.
await withPage({ session: null }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'signup'; render(); });
  await page.waitForTimeout(250);
  const fields = await page.evaluate(() => [...document.querySelectorAll('#app input')].map(i => i.name));
  check('signing up asks for an email and a password, and nothing else', fields.join() === 'id,password',
    fields.join());
  check('  with what continuing agrees to said under it, not as a box to tick',
    /you agree to Quota's/.test(await page.innerText('#app')) && /18 or older/.test(await page.innerText('#app')));
  check('  with the email field typed as one', await page.locator('#app input[name=id]').getAttribute('type') === 'email');
  await page.locator('#app input[name=id]').fill('new@example.com');
  await page.locator('#app input[name=password]').fill('hunter22');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(400);
  const up = await page.evaluate(() => self.__signups);
  check('  and it goes up as a real address', up.length === 1 && up[0].email === 'new@example.com', JSON.stringify(up));
  check('  confirmation is on, so there is no session and the screen asks for the code',
    await page.evaluate(() => S.auth) === 'verify'
    && /check your email/i.test(await page.locator('#app h2').innerText())
    && await page.locator('#app input[name=code]').count() === 1);
  check('    naming the address it went to', /new@example\.com/.test(await page.innerText('#app'))
    && await page.locator('#app input[name=email]').inputValue() === 'new@example.com');
  check('    with a keypad for the code, and the phone offered it from the email',
    await page.locator('#app input[name=code]').getAttribute('inputmode') === 'numeric'
    && await page.locator('#app input[name=code]').getAttribute('autocomplete') === 'one-time-code');
  await page.locator('#app button:has-text("Send a new code")').click();
  await page.waitForTimeout(300);
  const again = await page.evaluate(() => self.__resends);
  check('    and offering to send a new one', again.length === 1 && again[0].email === 'new@example.com' && again[0].type === 'signup',
    JSON.stringify(again));

  // A wrong code is refused and leaves them where they are.
  await page.evaluate(() => { self.__MODE.otpError = 'Token has expired or is invalid'; self.__alerts = []; });
  await page.locator('#app input[name=code]').fill('000000');
  await page.waitForTimeout(400);
  check('  a wrong code says so and stays on the screen', await page.evaluate(() => S.auth) === 'verify'
    && /wrong or has expired/i.test((await page.evaluate(() => self.__alerts)).join(' ')));

  // The same wrong code is not sent again on its own, however often the box says it changed.
  await page.evaluate(() => { self.__otps = []; const i = document.querySelector('#app input[name=code]'); i.dispatchEvent(new Event('input', {bubbles: true})); });
  await page.waitForTimeout(200);
  check('    and is not tried a second time by itself', await page.evaluate(() => self.__otps.length) === 0);
  await page.evaluate(() => { self.__MODE.otpError = null; self.__otps = []; });
  // Typed: nothing goes until the sixth digit, and then it goes with no button pressed, once,
  // even though a phone filling a box in can say so twice.
  await page.locator('#app input[name=code]').fill('');
  await page.locator('#app input[name=code]').pressSequentially('12345');
  check('  five digits wait for the sixth', await page.evaluate(() => self.__otps.length) === 0);
  await page.evaluate(() => { const i = document.querySelector('#app input[name=code]'); i.value = '123 456';
    for (let n = 0; n < 3; n++) i.dispatchEvent(new Event('input', {bubbles: true})); });
  await page.waitForTimeout(700);
  const otp = await page.evaluate(() => self.__otps);
  check('  the right code is checked against the address', otp.length === 1 && otp[0].email === 'new@example.com'
    && otp[0].token === '123456' && otp[0].type === 'signup', JSON.stringify(otp));
  check('    and it lets them in', await page.evaluate(() => !!me() && S.auth !== 'verify'));
});

// Logging in takes either, and the username never reveals the address behind it.
await withPage({ session: null }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(250);
  check('logging in accepts an email or a username', /email or username/i.test(await page.innerText('#app')));
  await page.locator('#app input[name=id]').fill('ari@example.com');
  await page.locator('#app input[name=password]').fill('hunter22');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  const ins = await page.evaluate(() => self.__logins);
  check('  an address is used as it is', ins.length === 1 && ins[0].email === 'ari@example.com', JSON.stringify(ins));

  // A username goes through the function, which does the swap where the address cannot
  // be read off the wire.
  await page.evaluate(() => { self.__logins = []; self.__fnCalls = [];
    const real = window.fetch;
    window.fetch = (u, o) => {
      if (String(u).includes('/functions/v1/signin')) {
        self.__fnCalls.push(JSON.parse(o.body));
        return Promise.resolve(new Response(JSON.stringify({access_token: 'a', refresh_token: 'r'}), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      return real(u, o);
    };
    S.me = null; S.auth = 'login'; render();
  });
  await page.waitForTimeout(250);
  await page.locator('#app input[name=id]').fill('ari');
  await page.locator('#app input[name=password]').fill('hunter22');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(600);
  const calls = await page.evaluate(() => self.__fnCalls);
  check('  a username is handed to the function instead', calls.length === 1 && calls[0].id === 'ari',
    JSON.stringify(calls));
  check('    and the page never asks the database which address it is',
    (await page.evaluate(() => self.__logins)).length === 0);
  check('    the session it returns is the one that gets used',
    (await page.evaluate(() => self.__sessions)).length === 1);
});

// Logging in before the code was typed goes back to the code screen, not a dead end.
await withPage({ session: null, unconfirmed: true }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(250);
  await page.locator('#app input[name=id]').fill('new@example.com');
  await page.locator('#app input[name=password]').fill('hunter22');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('an unconfirmed login is sent to type the code', await page.evaluate(() => S.auth) === 'verify'
    && await page.locator('#app input[name=email]').inputValue() === 'new@example.com');
});

// Forgetting the password sends a code, and says nothing about who has an account.
await withPage({ session: null }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'forgot'; render(); });
  await page.waitForTimeout(250);
  check('the reset screen asks for the email, not the username',
    await page.locator('#app input[name=email]').count() === 1
    && await page.locator('#app input[name=username]').count() === 0);
  check('  and offers no recovery code', !/recovery/i.test(await page.innerText('#app')));
  await page.locator('#app input[name=email]').fill('ari@example.com');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(400);
  const sent = await page.evaluate(() => self.__resets);
  check('  the code is asked for', sent.length === 1 && sent[0].email === 'ari@example.com', JSON.stringify(sent));
  check('  and the next screen takes it with the new password', await page.evaluate(() => S.auth) === 'resetcode'
    && await page.locator('#app input[name=code]').count() === 1
    && /if ari@example\.com has an account/i.test(await page.innerText('#app')));
  await page.locator('#app input[name=code]').fill('654321');
  await page.locator('#app input[name=password]').fill('brandnew1');
  await page.locator('#app input[name=again]').fill('brandnew1');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(700);
  const otp = await page.evaluate(() => self.__otps);
  check('  the code is checked as a reset', otp.length === 1 && otp[0].type === 'recovery'
    && otp[0].email === 'ari@example.com' && otp[0].token === '654321', JSON.stringify(otp));
  const edits = await page.evaluate(() => self.__userEdits);
  check('  and the new password is set', edits.length === 1 && edits[0].password === 'brandnew1',
    JSON.stringify(edits));
  check('    which leaves them signed in', await page.evaluate(() => !!me()));
});

// An account that is signed in but not finished sees one screen and nothing else.
await withPage({ session: { user: { id: 'u1' } }, noUsername: true }, async page => {
  await settle(page);
  check('a half-made account is asked to finish', /your name/i.test(await page.locator('#app h2').innerText()));
  const asks = await page.evaluate(() => [...document.querySelectorAll('#app input,#app select')].map(i => i.name));
  check('  for a name, a username and a birthday, and no longer a gender',
    asks.join() === 'display_name,username,birthday', asks.join());
  check('  every one of them required', await page.evaluate(() =>
    [...document.querySelectorAll('#app input,#app select')].every(i => i.required)));
  check('  and the rest of the app is not reachable around it',
    await page.locator('#bar').isHidden() && await page.locator('.post').count() === 0);
  check('    with a way out that is logging out, not skipping',
    /log out/i.test(await page.innerText('#app')));

  // A name somebody already has is refused before it is sent.
  await page.evaluate(() => { self.__alerts = []; });
  await page.locator('#app input[name=username]').fill('sam');
  await page.locator('#app input[name=display_name]').fill('Sam Two');
  await page.locator('#app input[name=birthday]').fill('1999-04-02');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(600);
  check('  a username somebody already has is refused', /taken/i.test((await page.evaluate(() => self.__alerts)).join(' ')),
    JSON.stringify(await page.evaluate(() => self.__alerts)));
  check('    and nothing was written', (await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && e.username))).length === 0);

  await page.locator('#app input[name=username]').fill('newname');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(700);
  const wrote = await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && e.username));
  check('  a free one is written with the rest of it', wrote.length === 1 && wrote[0].username === 'newname'
    && wrote[0].display_name === 'Sam Two' && wrote[0].birthday === '1999-04-02' && !('gender' in wrote[0]),
    JSON.stringify(wrote));
  check('    along with the terms ticked at signup', !!wrote[0].terms_accepted_at && wrote[0].terms_version === await page.evaluate(() => TERMS_VERSION),
    JSON.stringify(wrote));
  // And the proof of it: a record the database writes, with the version and a fingerprint
  // of the exact wording that was on the screen.
  const rec = await page.evaluate(() => self.__consents || []);
  check('    and a record of agreeing is written, with the version and the wording\'s fingerprint',
    rec.length === 1 && rec[0].p_method === 'signup' && rec[0].p_version === await page.evaluate(() => TERMS_VERSION)
    && /^[0-9a-f]{64}$/.test(rec[0].p_sha256 || '') && rec[0].p_build === await page.evaluate(() => BUILD), JSON.stringify(rec));
});

// The agreements screen: moderators only, every account with whether it has agreed to the
// terms as they stand, the history behind each, and a CSV of it all.
await withPage({ ...SIGNED_IN, mod: true }, async page => {
  await settle(page);
  await page.evaluate(() => openSettings()); await page.waitForTimeout(500);
  check('a moderator has the agreements screen in Settings', await page.locator('#app button:has-text("Users & agreements")').count() === 1);
  await page.locator('#app button:has-text("Users & agreements")').click(); await page.waitForTimeout(600);
  const txt = await page.innerText('#app');
  check('  which says how many are on the current terms', /1\s*of 2 on the current terms/.test(txt), txt.slice(0, 300));
  check('  and lists each account with where it stands', await page.locator('#adml .arow').count() === 2
    && await page.locator('#adml .pill.ok').count() === 1 && await page.locator('#adml .pill.warn').count() === 1);
  await page.locator('#adml .arow[data-uid="u1"] .top').click(); await page.waitForTimeout(200);
  const hist = await page.innerText('#adml .arow[data-uid="u1"] .hist');
  check('  tapping one shows every agreement on record, with where it came from', /203\.0\.113\.7/.test(hist) && /iPhone/.test(hist) && /Carried over/.test(hist), hist);
  await page.locator('.adm .search').fill('sam'); await page.waitForTimeout(200);
  check('  searching narrows it', await page.locator('#adml .arow').count() === 1);
  await page.locator('.adm .search').fill(''); await page.locator('.adm .chip:has-text("Deleted")').click(); await page.waitForTimeout(200);
  check('  and deleted accounts are kept, with their agreements', await page.locator('#adml .arow[data-uid="u9"]').count() === 1);
  const dl = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);
  await page.locator('.adm button:has-text("Download CSV")').click();
  const file = await dl;
  const csv = file ? (await (await import('node:fs/promises')).readFile(await file.path(), 'utf8')) : '';
  check('  and it all downloads as a spreadsheet, one row per agreement', csv.split('\n').length === 5 && /^agreed_at,username,email/.test(csv), csv.slice(0, 200));
  await page.locator('#app .back:has-text("Settings")').click(); await page.waitForTimeout(500);
  check('  and back goes to Settings', /preferences/i.test(await page.innerText('#app')) && await page.evaluate(() => S.admin === null),
    (await page.innerText('#app')).slice(0, 200));
});
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openSettings()); await page.waitForTimeout(500);
  check('  nobody else has it', await page.locator('#app button:has-text("Users & agreements")').count() === 0);
});

// ---- Reports (v56): moderators only, a list, a review, and the two decisions.
await withPage({ ...SIGNED_IN, mod: true, polishDown: true }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => openSettings()); await page.waitForTimeout(600);
  const row = page.locator('#app button.li:has-text("Reports")');
  check('a moderator has Reports in Settings', await row.count() === 1);
  check('  with a green badge saying how many are open', (await row.locator('.rbadge').innerText()).trim() === '2');
  await row.click(); await page.waitForTimeout(600);
  let txt = await page.innerText('#app');
  check('  the screen is called Reports, and says who else can see it', /Reports/i.test(txt) && /Only you and Justin can see this/.test(txt), txt.slice(0, 300));
  check('  with Open · 2 and Done tabs', /Open · 2/.test(txt) && /Done/.test(txt));
  check('  and a card for each thing reported', await page.locator('.rlist .rcard').count() === 2);
  const first = await page.locator('.rlist .rcard').first().innerText();
  check('  which says whose and what, why, how long it has waited, by whom and where',
    /Sam’s video/.test(first) && /Harassment/.test(first) && /waiting/.test(first) && /Reported by 2 people · Mornings/.test(first), first);
  check('  and their active strikes, in red when there are any', await page.locator('.rlist .rcard').first().locator('.rstk.on').count() === 1
    && /1 strike/.test(first));
  check('  a comment shows a chat icon rather than a picture', await page.locator('.rlist .rcard').nth(1).locator('.rthumb.chat').count() === 1);

  await page.locator('.rlist .rcard').first().click(); await page.waitForTimeout(500);
  txt = await page.innerText('#app');
  check('the review says where it is in the queue', /1 of 2/.test(txt), txt.slice(0, 200));
  check('  plays the clip itself', await page.locator('video.rmedia').count() === 1);
  check('  says it is hidden from the group while you decide', /Hidden from Mornings while you decide/.test(txt));
  check('  names the poster, their username, and their strikes', /@sam/.test(txt) && /1 of 3 strikes/.test(txt));
  check('  shows the caption and every report, with what they said', /big set today/.test(txt) && /@kim/.test(txt) && /@lee/.test(txt) && /keeps doing this/.test(txt));
  check('  and the two decisions', /Keep it up/.test(txt) && /Back up · no strike/.test(txt) && /Take it down/.test(txt) && /Strike \+ email/.test(txt));

  // Take it down: the sheet.
  await page.locator('.rdecide .down').click(); await page.waitForTimeout(300);
  let d = await page.innerText('#dlg');
  check('taking it down asks why, and says the poster reads it', /Take down Sam’s video/.test(d) && /It comes down for good\. The video is kept privately in case you need it later\./.test(d)
    && /Sam sees this in their email/.test(d), d);
  check('  shows the strike it would be, and what it leads to', /Strike 2 of 3/.test(d) && await page.locator('#dlg .tdm .bars i.now').count() === 1);
  check('  offers Serious, to suspend now', /Serious/.test(d) && /Skip the strikes and suspend Sam now/.test(d));
  check('  and says the reporter is thanked', /The reporter gets a thank-you push/.test(d));
  await page.locator('#tdraw').fill('caption was abusive to kim');
  await page.locator('#tdraw').blur(); await page.waitForTimeout(500);
  const says = await page.innerText('#tdout');
  check('  with the polish out of reach, the email says the note itself, tidied, and nothing complains',
    says === 'Caption was abusive to kim.' && !alerts.length && !/polishing/i.test(await page.innerText('#tdst')), `${says} | ${alerts.join(' | ')}`);
  await page.locator('#tdedit').click(); await page.locator('textarea#tdout').fill('Your caption was abusive, which is not allowed on Quota.');
  await page.locator('#dlg input[name=serious]').check(); await page.waitForTimeout(100);
  check('  serious says it suspends', /suspended now/.test(await page.innerText('#tdmeter')));
  await page.locator('#dlg button.tdgo').click(); await page.waitForTimeout(700);
  let dec = await page.evaluate(() => self.__decisions);
  check('  and sends the decision with the edited words and serious', dec.length === 1 && dec[0].decision === 'removed' && dec[0].report_id === 41
    && dec[0].polished === 'Your caption was abusive, which is not allowed on Quota.' && dec[0].serious === true && dec[0].raw === 'caption was abusive to kim', JSON.stringify(dec));
  txt = await page.innerText('#app');
  check('  then moves on to the next one', /Jo’s comment/.test(txt) || /i cant do this anymore/.test(txt), txt.slice(0, 300));

  // Self-harm: no strike, no Serious.
  await page.locator('.rdecide .down').click(); await page.waitForTimeout(300);
  d = await page.innerText('#dlg');
  check('a self-harm report has no strike, and says what they get instead', /No strike\. They’ll get a supportive email with crisis resources instead/.test(d)
    && !/Strike \d of 3/.test(d) && await page.locator('#dlg input[name=serious]').count() === 0, d);
  await page.locator('#dlg button:text-is("Cancel")').click(); await page.waitForTimeout(300);
  await page.locator('.rdecide .keep').click(); await page.waitForTimeout(700);
  dec = await page.evaluate(() => self.__decisions);
  check('keeping it up sends kept, and nothing else', dec.length === 2 && dec[1].decision === 'kept' && dec[1].report_id === 43 && !dec[1].polished, JSON.stringify(dec));
  txt = await page.innerText('#app');
  check('  and with nothing left, back to the list, which says so', /Nothing to review/.test(txt) && /Open · 0/.test(txt), txt.slice(0, 300));

  await page.locator('.rtabs .chip:has-text("Done")').click(); await page.waitForTimeout(300);
  txt = await page.innerText('#app');
  check('Done lists what was decided, by whom, and what was emailed', /Taken down|Suspended/.test(txt) && /Kept up/.test(txt) && /Justin/.test(txt)
    && /advertised a product/.test(txt), txt.slice(0, 600));
  const retry = page.locator('.rcard.done button:has-text("Retry email")');
  check('  an email that failed can be sent again', await retry.count() === 1);
  await retry.click(); await page.waitForTimeout(400);
  check('    and is', await page.evaluate(() => self.__retried) === 30);
  check('  a suspension can be lifted', await page.locator('.rcard.done button:has-text("Lift suspension")').count() >= 1);
  await page.locator('.rcard.done button:has-text("Lift suspension")').first().click(); await page.waitForTimeout(200);
  await page.locator('#dlg button.primary:has-text("Lift suspension")').click(); await page.waitForTimeout(400);
  check('    and is', await page.evaluate(() => self.__lifted) === 'u5');
});
// A push lands on the report it is about.
await withPage({ ...SIGNED_IN, mod: true }, async page => {
  await settle(page);
  await page.evaluate(() => goTarget('#report-42')); await page.waitForTimeout(800);
  const txt = await page.innerText('#app');
  check("a report's push opens that report, even when it is the second on the same thing", /Hidden from Mornings while you decide/.test(txt) && /@lee/.test(txt), txt.slice(0, 300));
});
// Hidden and taken-down rows never reach a moderator's own feed.
await withPage({ ...SIGNED_IN, mod: true, hidden: [100], removed: [101] }, async page => {
  await settle(page);
  check("a moderator's feed leaves out somebody else's post under review, and one taken down",
    await page.locator('.post[data-post="100"]').count() === 0 && await page.locator('.post[data-post="101"]').count() === 0
    && await page.locator('.post[data-post="102"]').count() === 1);
  check('  and a taken-down post counts for nothing', await page.evaluate(() => !S.hist.some(h => h.id === 101) && !S.posts.some(p => p.id === 101)));
});
// Your own post under review: still there for you, marked, and still counting.
await withPage({ ...SIGNED_IN, hidden: [1], held: [] }, async page => {
  await settle(page);
  const txt = await page.innerText('.post[data-post="1"]');
  check('your own post under review is still yours to see, marked Under review', /Under review/.test(txt) && /hidden from your group/.test(txt), txt.slice(0, 300));
  check('  and it still counts for your day', await page.evaluate(() => S.totals.some(t => t.u === 'u1' && t.d === today())));
});
// Somebody else's waiting post still counts for their day, without being shown.
await withPage({ ...SIGNED_IN, hidden: [100], held: [{ id: 100, group_id: 1, user_id: 'u2', day: new Date(Date.now() - 864e5).toLocaleDateString('en-CA'), metric: 'pushups', amount: 50, spin_id: null, challenge: null, created_at: new Date(Date.now() - 864e5).toISOString() }] }, async page => {
  await settle(page);
  check("somebody else's post under review is not shown", await page.locator('.post[data-post="100"]').count() === 0);
  check('  but its numbers still count for their day', await page.evaluate(() => S.totals.some(t => t.u === 'u2' && t.n === 50 && t.d === ymd(new Date(Date.now() - 864e5)))));
});
// Under review, it can't be deleted by whoever posted it (v57). The app says so before asking,
// and when the database keeps a row it thought it could delete, the file stays with it.
await withPage({ ...SIGNED_IN, hidden: [1], r2: true }, async page => {
  await settle(page);
  await page.evaluate(() => { self.confirm = () => { self.__asked = true; return true; }; delPost(1); }); await page.waitForTimeout(300);
  check('deleting your own post under review says why it can\'t be done',
    /This is under review and can't be deleted right now\./.test(await page.innerText('#dlg')), await page.innerText('#dlg'));
  check('  without asking first, or deleting anything', !(await page.evaluate(() => self.__asked))
    && !(await page.evaluate(() => self.__deletedPosts)).includes(1) && !(await page.evaluate(() => self.__r2removed || [])).length);
  check('  and the post is still on your screen', await page.locator('.post[data-post="1"]').count() === 1);
});
await withPage({ ...SIGNED_IN, keepDeletes: ['posts', 'comments', 'messages', 'stories'], r2: true }, async page => {
  await settle(page);
  await page.evaluate(() => { self.confirm = () => true; return delPost(1); }); await page.waitForTimeout(400);
  check('when the database keeps a post, the app says it is under review', /under review and can't be deleted/.test(await page.innerText('#dlg')));
  check('  and its file is not touched', !(await page.evaluate(() => self.__r2removed || [])).length, JSON.stringify(await page.evaluate(() => self.__r2removed)));
  await page.evaluate(() => { dlg(); S.msgs = [{id: 77, groupId: 1, userId: 'u1', body: 'hi', ts: Date.now()}]; delMessage(77); }); await page.waitForTimeout(300);
  check('  and the same for a message, which stays', /under review/.test(await page.innerText('#dlg')) && await page.evaluate(() => S.msgs.some(m => m.id === 77)));
});
// A report whose comment went with its post: the saved copy, marked as such, and both
// decisions still there (v58).
await withPage({ ...SIGNED_IN, mod: true, goneCard: true, polishDown: true }, async page => {
  await settle(page);
  await page.evaluate(() => goTarget('#report-44')); await page.waitForTimeout(700);
  const txt = await page.innerText('#app');
  check('a report on something deleted shows the copy saved when it was reported',
    /The original was deleted\. This is the copy saved when it was reported\./.test(txt) && /the saved words/.test(txt), txt.slice(0, 400));
  check('  and is not said to be hidden from anybody', !/Hidden from/.test(txt));
  check('  and can still be kept up or taken down', /Keep it up/.test(txt) && /Take it down/.test(txt));
  await page.locator('.rdecide .down').click(); await page.waitForTimeout(300);
  await page.locator('#tdraw').fill('abusive words'); await page.locator('#tdraw').blur(); await page.waitForTimeout(400);
  await page.locator('#dlg button.tdgo').click(); await page.waitForTimeout(700);
  const dec = await page.evaluate(() => self.__decisions);
  check('  taking it down sends the decision like any other', dec.length === 1 && dec[0].report_id === 44 && dec[0].decision === 'removed', JSON.stringify(dec));
});
// A report from somebody who has since deleted their account: still there, said so where the
// name would be, and both decisions still work (v59).
for (const decision of ['kept', 'removed']) {
  await withPage({ ...SIGNED_IN, mod: true, goneReporter: true, polishDown: true }, async page => {
    await settle(page);
    await page.evaluate(() => openReports()); await page.waitForTimeout(600);
    const card = page.locator('.rlist .rcard', { hasText: 'Reporter deleted their account' }).first();
    if (decision === 'kept') {
      check('a report from a deleted account is still on Reports, saying so where the name would be',
        await card.count() === 1 && /Reporter deleted their account · Mornings/.test(await card.innerText()), await page.innerText('#app'));
    }
    await card.click(); await page.waitForTimeout(500);
    if (decision === 'kept') {
      const txt = await page.innerText('#app');
      check('  and its review says so too, with what they wrote', /Reporter deleted their account/.test(txt) && /posted the same clip twice/.test(txt), txt.slice(0, 500));
      await page.locator('.rdecide .keep').click(); await page.waitForTimeout(700);
    } else {
      await page.locator('.rdecide .down').click(); await page.waitForTimeout(300);
      await page.locator('#tdraw').fill('duplicate'); await page.locator('#tdraw').blur(); await page.waitForTimeout(400);
      await page.locator('#dlg button.tdgo').click(); await page.waitForTimeout(700);
    }
    const dec = await page.evaluate(() => self.__decisions);
    check(`  and ${decision === 'kept' ? 'Keep it up' : 'Take it down'} works on it`, dec.length === 1 && dec[0].report_id === 45 && dec[0].decision === decision, JSON.stringify(dec));
  });
}
// The moderators are named by their moderator names, from the database.
await withPage({ ...SIGNED_IN, mod: true }, async page => {
  await settle(page);
  await page.evaluate(() => openReports('done')); await page.waitForTimeout(600);
  const txt = await page.innerText('#app');
  check('Reports says who else can see it by name, and Done says who decided', /Only you and Justin can see this/.test(txt) && /Justin ·/.test(txt), txt.slice(0, 400));
});
// Nobody else gets Reports, and the database says no if they try.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openSettings()); await page.waitForTimeout(500);
  check('nobody but a moderator has Reports in Settings', await page.locator('#app button.li:has-text("Reports")').count() === 0);
  await page.evaluate(() => goTarget('#reports')); await page.waitForTimeout(500);
  check('  and opening it anyway says only a moderator can see it', /Only a moderator can see this/.test(await page.innerText('#app')));
});
// Suspended: a banner, and nothing new.
await withPage({ ...SIGNED_IN, suspended: true }, async page => {
  await settle(page);
  check('a suspended account sees a banner saying so', /Your account is suspended\. Reply to the email we sent if you think this is a mistake\./.test(await page.innerText('#app')));
  await page.evaluate(() => storyCam()); await page.waitForTimeout(250);
  check('  and is told, rather than shown the story camera', await page.evaluate(() => !$('#cam').open) && /Your account is suspended/.test(await page.innerText('#dlg')) && !/New story/.test(await page.innerText('#dlg')));
  await page.evaluate(() => { dlg(); openCam('post'); }); await page.waitForTimeout(250);
  check('  and cannot open the camera to post', /Your account is suspended/.test(await page.innerText('#dlg')));
});
// Reporting something takes it off your screen at once, since the database has hidden it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => reportDlg('post', 100, 'u2')); await page.waitForTimeout(150);
  await page.locator('#dlg input[value=spam]').check();
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(400);
  check('a post you report leaves your screen straight away', await page.locator('.post[data-post="100"]').count() === 0);
});

// The private numbers page counts who is active from the app saying it is open.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('the app says it is open, for counting who is active', await page.evaluate(() => self.__rpcs.includes('seen')));
  await page.evaluate(() => openSettings()); await page.waitForTimeout(400);
  check('  and there is no numbers screen in the app itself', !/Live numbers/.test(await page.innerText('#app')));
});

// Agreeing again after the documents change writes a record of its own.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { S.me.terms_accepted_at = null; render(); });
  await page.waitForTimeout(200);
  await page.locator('#app button:has-text("I agree")').click();
  await page.waitForTimeout(600);
  const rec = await page.evaluate(() => self.__consents || []);
  check('agreeing again after a change writes its own record',
    rec.length === 1 && rec[0].p_method === 'reaccept' && /^[0-9a-f]{64}$/.test(rec[0].p_sha256 || ''), JSON.stringify(rec));
});

// Logging out forgets where you were, or the next account in opens on somebody else's
// Settings, before it even has a group.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openSettings());
  await page.waitForTimeout(300);
  await page.evaluate(() => logout());
  await page.waitForTimeout(400);
  check('logging out from Settings leaves Settings behind', await page.evaluate(() => !S.settings && !S.open && S.tab === 'feed' && S.auth === 'welcome'));
});

// An address that already has an account is said to, and goes to logging in with it.
await withPage({ session: null, emailTaken: true }, async page => {
  await settle(page);
  await page.evaluate(() => { self.__alerts = []; S.auth = 'signup'; render(); });
  await page.waitForTimeout(200);
  await page.locator('#app input[name=id]').fill('ari@example.com');
  await page.locator('#app input[name=password]').fill('hunter22');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(400);
  check('signing up with an email that has an account says so', /already has an account/.test((await page.evaluate(() => self.__alerts)).join(' ')),
    JSON.stringify(await page.evaluate(() => self.__alerts)));
  check('  and goes to logging in, not to waiting for a code that never comes',
    await page.evaluate(() => S.auth) === 'login' && await page.locator('#app input[name=id]').inputValue() === 'ari@example.com');
});

// Somebody back from Apple or Google has a name already. It is filled in, a username is
// suggested from it and checked, and nobody under eighteen gets through.
await withPage({ session: { user: { id: 'u1' } }, noUsername: true, meta: { full_name: 'Ari Marants' } }, async page => {
  await settle(page);
  check('a name from Apple or Google is filled in', await page.locator('#app input[name=display_name]').inputValue() === 'Ari Marants');
  check('  and a username suggested from it', await page.locator('#app input[name=username]').inputValue() === 'arimarants');
  await page.waitForTimeout(300);
  check('    and said to be free', /@arimarants is free/.test(await page.locator('#unick').innerText()), await page.locator('#unick').innerText());
  await page.locator('#app input[name=username]').fill('sam');
  await page.waitForTimeout(300);
  check('  one somebody has is said to be taken while it is typed', /taken/.test(await page.locator('#unick').innerText()));
  await page.evaluate(() => { self.__alerts = []; });
  await page.locator('#app input[name=username]').fill('ari_m');
  const young = new Date(); young.setFullYear(young.getFullYear() - 17);
  await page.locator('#app input[name=birthday]').fill(young.toLocaleDateString('en-CA'));
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(400);
  check('  a birthday under eighteen is turned away', /Quota is for people 18 and over\./.test((await page.evaluate(() => self.__alerts)).join(' '))
    && (await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && e.username))).length === 0);
  check('  eighteen is counted to the day: the birthday itself counts', await page.evaluate(() => ageOn('2005-06-15', '2023-06-15') === 18
    && ageOn('2005-06-15', '2023-06-14') === 17 && ageOn('2005-12-31', '2024-01-01') === 18 && ageOn('2008-02-29', '2026-02-28') === 17
    && ageOn('2008-02-29', '2026-03-01') === 18 && ADULT === 18));
  // Exactly eighteen today is let in.
  const eighteen = new Date(); eighteen.setFullYear(eighteen.getFullYear() - 18);
  await page.evaluate(() => { self.__alerts = []; });
  check('  exactly eighteen today is old enough', await page.evaluate(d => ageOn(d) >= ADULT, eighteen.toLocaleDateString('en-CA')));
  await page.locator('#app input[name=birthday]').fill(eighteen.toLocaleDateString('en-CA'));
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(700);
  check('  a finished account asks for its welcome email',
    (await page.evaluate(() => self.__invokes || [])).some(x => x.name === 'welcome'), JSON.stringify(await page.evaluate(() => self.__invokes)));
});
// Apple and Google in a browser: none for now (WEB_OAUTH is off), whatever Supabase says.
const asPhone = ua => page => page.addInitScript(u => Object.defineProperty(navigator, 'userAgent', { get: () => u }), ua);
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const SAMSUNG_UA = 'Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36';
for (const [label, ua, want] of [['an iPhone', IPHONE_UA, ''], ['a Samsung', SAMSUNG_UA, '']]) {
  await withPage(null, async page => {
    await asPhone(ua)(page);
    await page.route(LIB, r => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    await page.route('**/auth/v1/settings', r => r.fulfill({ json: { external: { apple: true, google: true, email: true } } }));
    await page.addInitScript(m => { self.__MODE = m; }, { session: null });
    await page.goto(`${base}/?local`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    const got = await page.evaluate(() => [...document.querySelectorAll('#app .oauth')].map(b => b.classList[1]).join());
    check(`${label} in a browser is offered no Apple or Google, even switched on`, got === want && await page.evaluate(() => !WEB_OAUTH), got);
  });
}
await withPage({ session: null }, async page => {
  await settle(page);
  check('nothing switched on in Supabase means no Apple or Google buttons',
    await page.locator('#app .oauth').count() === 0 && /create an account/i.test(await page.innerText('#app')));
});
await withPage({ session: null, providers: { google: true } }, async page => {
  await settle(page);
  check('Google on in Supabase is still no Google button in a browser', await page.locator('#app .oauth').count() === 0);
  check('  and email is the way in', await page.locator('#app button.primary:has-text("Create an account")').count() === 1);
  // oauth() itself still works, for when WEB_OAUTH is turned back on.
  await page.evaluate(() => oauth('google'));
  await page.waitForTimeout(200);
  const o = await page.evaluate(() => self.__oauth || []);
  check('  tapping it goes to Google and back to this page', o.length === 1 && o[0].provider === 'google'
    && o[0].options.redirectTo === await page.evaluate(() => location.origin + '/'), JSON.stringify(o));
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(200);
  check('  nor on the log-in screen', await page.locator('#app .oauth').count() === 0);
  // Coming back from Google with a refusal in the address says so in words.
  await page.evaluate(() => { self.__alerts = [];
    history.replaceState(null, '', '#error=access_denied&error_description=denied'); goToHash(); });
  check('  a cancelled Google sign-in says so', /cancelled/.test((await page.evaluate(() => self.__alerts)).join(' ')) && !(await page.evaluate(() => location.hash)));
});
// Inside the App Store app: the phone's own sheets, never a redirect.
await withNative({ session: null, providers: { apple: true, google: true } }, async page => {
  await settle(page);
  check('inside the iPhone app Apple shows first, then Google, now its client ID is filled in',
    await page.evaluate(() => [...document.querySelectorAll('#app .oauth')].map(b => b.classList[1]).join()) === 'apple,google');
  check('  Google comes after Apple, never without it, and stays hidden while its client ID is a placeholder', await page.evaluate(() => {
    const id = '123-abc.apps.googleusercontent.com', both = {apple: true, google: true};
    return nativeOffers(both, 'ios', true, id).join() === 'apple,google'
      && nativeOffers({google: true}, 'ios', true, id).join() === ''
      && nativeOffers(both, 'ios', true, 'REPLACE_WITH_GOOGLE_IOS_CLIENT_ID').join() === 'apple'
      && nativeOffers(both, 'ios', false, id).join() === '' && nativeOffers(both, 'web', true, id).join() === '';
  }));
  check('  on Android: Google alone, only with a real Web client ID, the plugin, and Google switched on', await page.evaluate(() => {
    const id = '123-abc.apps.googleusercontent.com', both = {apple: true, google: true};
    return nativeOffers(both, 'android', true, id).join() === 'google' && nativeOffers({google: true}, 'android', true, id).join() === 'google'
      && nativeOffers({apple: true}, 'android', true, id).join() === '' && nativeOffers(both, 'android', false, id).join() === ''
      && nativeOffers(both, 'android', true, 'REPLACE_WITH_GOOGLE_WEB_CLIENT_ID').join() === '';
  }));
  const n = await page.evaluate(async () => { const a = await makeNonce(), b = await makeNonce();
    const h = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(a.raw)));
    return {raw: a.raw, hashed: a.hashed, h, differs: a.raw !== b.raw}; });
  check('a nonce is 32 random bytes, and Apple gets its SHA-256', /^[0-9a-f]{64}$/.test(n.raw) && n.hashed === n.h && n.hashed !== n.raw && n.differs, JSON.stringify(n));
  // On the log-in screen too.
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(150);
  check('  the log-in screen has the Apple button', await page.locator('#app .oauth.apple').count() === 1);
});
// A new person through Apple, arriving on an invite: the sheet, the token with the raw nonce,
// the name Apple gave kept, every gate still in front of them, and the invite still waiting.
await withNative({ session: null, noUsername: true, providers: { apple: true }, socialProfile: { givenName: 'Ari', familyName: 'Marants' } }, async page => {
  await page.evaluate(() => setPending('abc123XYZ789'));
  await settle(page);
  await page.locator('#app .oauth.apple').click();
  await page.waitForTimeout(900);
  const got = await page.evaluate(() => ({ login: __native.socialLogins, init: __native.socialInit, tokens: self.__idTokens, edits: self.__userEdits,
    invokes: (self.__invokes || []).filter(x => x.name === 'apple'), code: pendingJoin(), joined: !!self.__joined }));
  const sent = got.login && got.login[0], tok = got.tokens && got.tokens[0];
  check('Apple opens the phone\'s sheet with a hashed nonce, and Supabase gets the raw one', sent && sent.provider === 'apple' && tok && tok.provider === 'apple'
    && tok.token === 'header.payload.sig' && /^[0-9a-f]{64}$/.test(tok.nonce) && sent.options.nonce !== tok.nonce, JSON.stringify(got));
  check('  the Apple code goes to the server to be kept for revoking', got.invokes.length === 1 && got.invokes[0].body.action === 'link' && got.invokes[0].body.code === 'code123');
  check('  the name Apple gave once is kept on the account', got.edits.some(e => e.data && e.data.full_name === 'Ari Marants'), JSON.stringify(got.edits));
  check('  and a new account still has the username and the birthday to go', await page.locator('#app input[name=username]').count() === 1
    && await page.locator('#app input[name=birthday][required]').count() === 1);
  check('  with the invite still waiting for when they are done', got.code === 'abc123XYZ789' && !got.joined, JSON.stringify(got));
  check('  and still under 18 is refused', await page.evaluate(() => ageOn('2010-01-01') < ADULT));
});
const GOOGLE_ID = /const GOOGLE_IOS_CLIENT_ID = '([^']+)'/.exec(readSync(new URL('../app/index.html', import.meta.url), 'utf8'))[1];
// Somebody coming back through Google, once its client ID is in: straight in, and the crew
// they were invited to joined there and then, as a log-in by email does.
await withNative({ session: null, providers: { apple: true, google: true } }, async page => {
  await page.evaluate(() => setPending('abc123XYZ789'));
  await settle(page);
  await page.evaluate(() => nativeSignIn('google'));
  await page.waitForTimeout(900);
  const got = await page.evaluate(() => ({ tokens: self.__idTokens, init: __native.socialInit, apple: (self.__invokes || []).filter(x => x.name === 'apple'),
    joined: !!self.__joined, code: pendingJoin(), user: !!me()?.username, login: __native.socialLogins }));
  check('a returning person through Google is signed in with the Google token', got.tokens && got.tokens[0].provider === 'google' && got.user, JSON.stringify(got));
  check('  with Google set up on the phone from GOOGLE_IOS_CLIENT_ID, online', got.init && !!got.init.apple && got.init.google
    && got.init.google.iOSClientId === GOOGLE_ID && got.init.google.mode === 'online', JSON.stringify(got.init));
  // The iPhone set-up exactly as before the Android one: nothing of Android's in it.
  check('  and the iPhone set-up is untouched by Android: the same keys, the same scopes', JSON.stringify(Object.keys(got.init.google)) === '["iOSClientId","mode"]'
    && JSON.stringify(Object.keys(got.init)) === '["apple","google"]' && JSON.stringify(got.init.apple) === '{"clientId":"app.hitquota.quota","useProperTokenExchange":true}'
    && JSON.stringify(got.login[0].options.scopes) === '["email","profile"]', JSON.stringify(got));
  check('  nothing sent to the Apple function for a Google sign-in', !got.apple.length);
  check('  and the invite they arrived on taken straight away', got.joined && got.code === '', JSON.stringify(got));
});
// Closing the sheet is not an error; a refusal is said in words.
await withNative({ session: null, providers: { apple: true }, socialError: 'The operation couldn\u2019t be completed. (com.apple.AuthenticationServices.AuthorizationError error 1001.)' }, async (page, alerts) => {
  await settle(page);
  await page.locator('#app .oauth.apple').click();
  await page.waitForTimeout(400);
  check('cancelling the Apple sheet says nothing and signs nobody in', !alerts.length && !(await page.evaluate(() => self.__idTokens || [])).length, alerts.join());
});

// ---- The Play Store app: Google alone through Credential Manager, from the Web client ID.
const GOOGLE_WEB_ID = /const GOOGLE_WEB_CLIENT_ID = '([^']+)'/.exec(readSync(new URL('../app/index.html', import.meta.url), 'utf8'))[1];
const WEB_ID_SET = /\.apps\.googleusercontent\.com$/.test(GOOGLE_WEB_ID);
await withNative({ session: null, providers: { apple: true, google: true } }, async page => {
  await settle(page);
  const shown = await page.evaluate(() => [...document.querySelectorAll('#app .oauth')].map(b => b.classList[1]).join());
  check(`inside the Android app: ${WEB_ID_SET ? 'Google alone, never Apple' : 'no Apple or Google while GOOGLE_WEB_CLIENT_ID is a placeholder'}`,
    shown === (WEB_ID_SET ? 'google' : ''), shown);
  check('  and email is still the way in', await page.locator('#app button:has-text("Create an account")').count() === 1);
}, 'android');
await withNative({ session: null, providers: { google: true } }, async page => {
  await page.evaluate(() => setPending('abc123XYZ789'));
  await settle(page);
  await page.evaluate(() => nativeSignIn('google'));
  await page.waitForTimeout(900);
  const got = await page.evaluate(() => ({ tokens: self.__idTokens, init: __native.socialInit, login: __native.socialLogins,
    apple: (self.__invokes || []).filter(x => x.name === 'apple'), joined: !!self.__joined, user: !!me()?.username }));
  const sent = got.login && got.login[0], tok = got.tokens && got.tokens[0];
  check('Android signs in through Google with the Google token', tok && tok.provider === 'google' && tok.token === 'header.payload.sig' && got.user, JSON.stringify(got));
  check('  Google set up from the Web client ID, online, skipping the access-token step, and no Apple', got.init && !got.init.apple
    && JSON.stringify(got.init.google) === JSON.stringify({ webClientId: GOOGLE_WEB_ID, mode: 'online', skipAuthOnlyAuthorizationAfterSignIn: true }), JSON.stringify(got.init));
  check('  the sheet gets the hashed nonce and no scopes (the plugin refuses them on Android), Supabase the raw one', sent && sent.provider === 'google'
    && JSON.stringify(Object.keys(sent.options)) === '["nonce"]' && /^[0-9a-f]{64}$/.test(tok.nonce) && sent.options.nonce !== tok.nonce, JSON.stringify(got));
  check('  nothing sent to the Apple function, and the invite taken', !got.apple.length && got.joined);
}, 'android');
await withNative({ session: null, providers: { google: true }, socialError: 'Google Sign-In cancelled by user' }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => nativeSignIn('google'));
  await page.waitForTimeout(400);
  check('cancelling the Android Google sheet says nothing and signs nobody in', !alerts.length && !(await page.evaluate(() => self.__idTokens || [])).length, alerts.join());
}, 'android');

// Logging in with a code instead of the password.
await withPage({ session: null }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(200);
  await page.locator('#app input[name=id]').fill('ari@example.com');
  await page.locator('#app button:has-text("Email me a code instead")').click();
  await page.waitForTimeout(200);
  check('a code instead of the password keeps the email that was typed',
    await page.locator('#app input[name=email]').inputValue() === 'ari@example.com');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(300);
  const sent = await page.evaluate(() => self.__otpSends || []);
  check('  and asks for a code that only logs in, never makes an account',
    sent.length === 1 && sent[0].email === 'ari@example.com' && sent[0].options.shouldCreateUser === false, JSON.stringify(sent));
  check('  then asks for the code', await page.locator('#app input[name=code]').count() === 1);
  await page.locator('#app input[name=code]').fill('123456');
  await page.waitForTimeout(700);
  check('  which goes as soon as it is all in, once', (await page.evaluate(() => self.__otps)).length === 1);
  const otp = (await page.evaluate(() => self.__otps)).at(-1);
  check('  which logs in', otp && otp.type === 'email' && otp.email === 'ari@example.com' && otp.token === '123456'
    && await page.evaluate(() => !!S.me), JSON.stringify(otp));
});

// A wrong password: the email (or username) stays, only the password is emptied, and the
// cursor goes back into it. The message is the app's own, not the browser's.
await withPage({ session: null, loginError: true }, async page => {
  const said = [];
  page.on('dialog', d => said.push(d.message()));
  await settle(page);
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(200);
  await page.locator('#app input[name=id]').fill('ari@example.com');
  await page.locator('#app input[name=password]').fill('not-it');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('a wrong password keeps the email that was typed', await page.locator('#app input[name=id]').inputValue() === 'ari@example.com');
  check('  and empties only the password', await page.locator('#app input[name=password]').inputValue() === '');
  check('  says so in the app\'s own dialog', said.some(m => /wrong/i.test(m)), JSON.stringify(said));
  check('  and puts the cursor back in the password', await page.evaluate(() => document.activeElement && document.activeElement.name === 'password'));
});
await withPage({ session: null, signUpError: 'Password should be at least 6 characters' }, async page => {
  await settle(page);
  await page.evaluate(() => { S.auth = 'signup'; render(); });
  await page.waitForTimeout(200);
  await page.locator('#app input[name=id]').fill('new@example.com');
  await page.locator('#app input[name=password]').fill('abcdefg');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('a sign-up that fails keeps the email too', await page.locator('#app input[name=id]').inputValue() === 'new@example.com'
    && await page.locator('#app input[name=password]').inputValue() === '');
});
// Every password box has an eye: a real button with a name, a fingertip big, that shows and
// hides what was typed, keeps the box's autocomplete, and is back to hidden after a redraw.
await withPage({ session: null }, async page => {
  await settle(page);
  for (const mode of ['login', 'signup', 'resetcode']) {
    await page.evaluate(m => { S.auth = m; S.sentTo = 'a@b.co'; render(); }, mode);
    await page.waitForTimeout(150);
    const r = await page.evaluate(() => [...document.querySelectorAll('#app input[name=password], #app input[name=again]')].map(i => {
      const b = i.nextElementSibling, box = b && b.getBoundingClientRect();
      return { eye: !!b && b.classList.contains('eye') && b.type === 'button', label: b && b.getAttribute('aria-label'),
        w: box && box.width, h: box && box.height, ac: i.getAttribute('autocomplete'), raw: i.hasAttribute('data-raw') };
    }));
    check(`  ${mode}: every password box has an eye button, 44 by 44, named, with its autocomplete kept`,
      r.length > 0 && r.every(x => x.eye && x.label === 'Show password' && x.w >= 44 && x.h >= 44 && /password/.test(x.ac) && x.raw), JSON.stringify(r));
  }
  await page.evaluate(() => { S.auth = 'login'; render(); });
  await page.waitForTimeout(150);
  await page.locator('#app input[name=password]').fill('secret1');
  await page.locator('#app .pw .eye').click();
  check('the eye shows the password', await page.locator('#app input[name=password]').getAttribute('type') === 'text'
    && await page.locator('#app .pw .eye').getAttribute('aria-label') === 'Hide password');
  await page.locator('#app .pw .eye').click();
  check('  and hides it again', await page.locator('#app input[name=password]').getAttribute('type') === 'password');
  await page.locator('#app .pw .eye').click();
  await page.evaluate(() => { S.auth = 'signup'; render(); S.auth = 'login'; render(); });
  check('  and a redraw puts it back to hidden', await page.locator('#app input[name=password]').getAttribute('type') === 'password');
});
// Asking yes or no is the app's own dialog, and its answer is what the code acts on.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    self.__realAsk = true;
    const d = document.getElementById('ask');
    // Waited for by name: the second opens only once the first is quite gone, however long
    // a busy machine takes over it.
    const up = async t => { for (let i = 0; i < 200 && !(d.open && d.querySelector('p')?.textContent === t); i++) await new Promise(r => setTimeout(r, 25)); };
    const yes = ask('Delete this?', 'Delete');
    await up('Delete this?');
    const shown = { open: d.open, text: d.querySelector('p').textContent, btns: [...d.querySelectorAll('button')].map(b => b.textContent) };
    d.querySelector('button.bad').click();
    const no = ask('Leave?', 'Leave');
    await up('Leave?');
    d.querySelector('button:not(.bad)').click();
    return { shown, yes: await yes, no: await no };
  });
  check('the app asks in its own dialog', r.shown.text === 'Delete this?' && r.shown.btns.join() === 'Delete,Cancel', JSON.stringify(r));
  check('  and acts on yes and on no', r.yes === true && r.no === false, JSON.stringify(r));
});
// The iPhone app's keyboard: its height, from the Keyboard plugin, is what the page makes room
// for, and the tab bar goes while it is up. Faked here as the plugin fires it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    NKB = 300; fitBar();
    const up = { kb: getComputedStyle(document.documentElement).getPropertyValue('--kb').trim(), keys: document.documentElement.classList.contains('keys') };
    NKB = 0; fitBar();
    return { up, down: getComputedStyle(document.documentElement).getPropertyValue('--kb').trim(), keys: document.documentElement.classList.contains('keys') };
  });
  check('a keyboard the plugin reports is room made for it', r.up.kb === '300px' && r.up.keys, JSON.stringify(r));
  check('  and all of it given back when it goes', r.down === '0px' && !r.keys, JSON.stringify(r));
});

// Presets are a place to start, not a choice: they fill the same form.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.locator('#app .way:has-text("Start a group")').click();
  await page.waitForTimeout(300);
  check('starting a crew offers common goals to start from', await page.locator('#dlg .presets button').count() === 6);
  await page.locator('#dlg .presets button:has-text("Read 20 pages")').click();
  check('  one opens the group form filled in, still editable',
    await page.locator('#dlg input[name=name]').inputValue() === 'Book club'
    && await page.locator('#dlg input[name=metric]').inputValue() === 'pages'
    && await page.locator('#dlg input[name=target]').inputValue() === '20');
  await page.locator('#dlg input[name=name]').fill('Night readers');
  await page.locator('#dlg .presets button:has-text("50 pushups")').click();
  check('  and one picked inside the form keeps a name already typed',
    await page.locator('#dlg input[name=name]').inputValue() === 'Night readers'
    && await page.locator('#dlg input[name=metric]').inputValue() === 'pushups');
});

// An account made before there were real addresses gets a screen asking for one.
await withPage({ session: { user: { id: 'u1' } }, email: 'ari@users.quota.local' }, async page => {
  await settle(page);
  check('an account with a made-up address is asked for a real one',
    await page.evaluate(() => S.needEmail) === true && /add your email/i.test(await page.locator('#app h2').innerText())
    && await page.locator('#bar').isHidden() && await page.locator('.post').count() === 0);
  check('  saying why it matters', /forget your password/i.test(await page.innerText('#app')));

  // "Not now" lets them in, with a card that brings the screen back.
  await page.locator('#app button:has-text("Not now")').click();
  await page.waitForTimeout(400);
  check('  "Not now" lets them in', await page.locator('.post').count() > 0 && await page.locator('#bar').isVisible());
  check('    with a card on the feed that keeps asking', await page.locator('.warn-card').count() === 1);
  await page.locator('.warn-card button').click();
  await page.waitForTimeout(400);
  check('    which brings the screen back', /add your email/i.test(await page.locator('#app h2').innerText()));

  await page.locator('#app input[name=email]').fill('ari@example.com');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  const edits = await page.evaluate(() => self.__userEdits);
  check('  adding one asks for a code', edits.length === 1 && edits[0].email === 'ari@example.com',
    JSON.stringify(edits));
  check('    and the screen takes it', await page.locator('#app input[name=code]').count() === 1
    && /ari@example\.com/.test(await page.innerText('#app')));
  await page.locator('#app input[name=code]').fill('111222');
  await page.waitForTimeout(500);
  const otp = await page.evaluate(() => self.__otps);
  check('  the code is checked as a change of address', otp.length === 1 && otp[0].type === 'email_change'
    && otp[0].email === 'ari@example.com' && otp[0].token === '111222', JSON.stringify(otp));
  check('    and then it stops asking', await page.evaluate(() => S.needEmail) === false
    && await page.locator('.warn-card').count() === 0 && await page.locator('.post').count() > 0);
});
await withPage({ session: { user: { id: 'u1' } }, email: 'ari@example.com' }, async page => {
  await settle(page);
  check('an account that already has one is not asked', await page.evaluate(() => S.needEmail) === false
    && await page.locator('.warn-card').count() === 0 && await page.locator('.post').count() > 0);
  // And it can change it from Settings, through the same screen.
  await page.evaluate(() => { S.tab = 'profile'; S.settings = true; render(); });
  await page.waitForTimeout(300);
  await page.locator('.li:has-text("Email")').click();
  await page.waitForTimeout(300);
  check('  Settings changes it through the same screen', /change your email/i.test(await page.locator('#app h2').innerText())
    && /ari@example\.com/.test(await page.innerText('#app')));
  await page.locator('#app button:has-text("Cancel")').click();
  await page.waitForTimeout(300);
  check('    and Cancel goes back', await page.evaluate(() => S.editEmail) === false && await page.evaluate(() => S.settings) === true);
});

// The bar is the whole gradient, and how far along you are is how much of it shows. A
// fill that carried the gradient itself would squeeze dark-to-light into every width, so
// a quarter done would look the same as finished.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const bar = page.locator('.mini i').first();
  check('the quota bar is a gradient, not a colour', await bar.evaluate(el =>
    /linear-gradient/.test(getComputedStyle(el).backgroundImage)), await bar.evaluate(el => getComputedStyle(el).backgroundImage));
  check('  running dark to light', await bar.evaluate(el => {
    const g = getComputedStyle(el).backgroundImage;
    return g.indexOf('11, 90, 52') < g.indexOf('72, 236, 139');
  }));
  check('  and the gradient is the bar, so the unearned part is covered rather than coloured',
    await bar.evaluate(el => {
      const c = getComputedStyle(el, '::after');
      return c.marginLeft !== '0px' || c.width === '0px' || /calc/.test(c.width);
    }));
  // A quarter done shows a quarter of the gradient: the cover starts a quarter along. The
  // bar animates to a new width, so this reads it once it has arrived rather than on the
  // way, which is the old value.
  const at = async pct => {
    await page.evaluate(p => document.querySelector('.mini i').style.setProperty('--w', p + '%'), pct);
    await page.waitForTimeout(550);
    return page.evaluate(() => {
      const el = document.querySelector('.mini i');
      return Math.round(parseFloat(getComputedStyle(el, '::after').marginLeft) / el.getBoundingClientRect().width * 100);
    });
  };
  const q25 = await at(25), q100 = await at(100), q0 = await at(0);
  check('  a quarter done covers from a quarter along', Math.abs(q25 - 25) <= 1, String(q25));
  check('    and finished covers nothing', Math.abs(q100 - 100) <= 1, String(q100));
  check('    while nothing done covers all of it', q0 === 0, String(q0));
});

// A reply can be liked, and whoever wrote it is the one who hears about it.
await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  await page.evaluate(() => {
    S.comments = [{id: 801, postId: S.posts[0].id, userId: 'u2', body: 'strong work', ts: Date.now() - 6e5}];
    S.clikes = []; render();
  });
  await page.waitForTimeout(250);
  const heart = page.locator('.clist .c .clk').first();
  check('a reply carries a heart', await heart.count() === 1);
  check('  empty until somebody presses it', !await heart.evaluate(b => b.classList.contains('on'))
    && !/\d/.test(await heart.innerText()));
  await heart.click();
  await page.waitForTimeout(300);
  check('  tapping it counts at once', await heart.evaluate(b => b.classList.contains('on'))
    && (await page.locator('.clist .c .clkn').first().innerText()) === '1');
  check('    with the like really sent', (await page.evaluate(() => self.__clikes)).length === 1,
    JSON.stringify(await page.evaluate(() => self.__clikes)));
  await heart.click();
  await page.waitForTimeout(300);
  check('  and again takes it back', !await heart.evaluate(b => b.classList.contains('on'))
    && (await page.evaluate(() => self.__clikes)).length === 0);
  check('  a reply still being written offers no heart', await page.evaluate(() => {
    S.comments = [{id: -1, postId: S.posts[0].id, userId: 'u1', body: 'pending', pending: true}]; render();
    return document.querySelectorAll('.clist .c .clk').length === 0;
  }));
});

// A notification lands on the thing it is about, not near it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const pid = await page.evaluate(() => S.posts[0].id);
  await page.evaluate(p => {
    S.comments = Array.from({length: 8}, (_, i) => ({id: 810 + i, postId: p, userId: 'u2', body: 'reply ' + i, ts: Date.now() - i * 6e4}));
    render();
  }, pid);
  await page.waitForTimeout(250);
  await page.evaluate(() => { location.hash = '#comment-815'; });
  await page.waitForTimeout(600);
  check('a notification about a reply opens the post it is under',
    await page.evaluate(() => S.tab) === 'feed' && await page.locator(`[data-post="${pid}"]`).count() === 1);
  check('  and marks which reply it was', await page.locator('.clist .c[data-cmt="815"]').count() === 1);
  check('    scrolled to, rather than left somewhere up the page', await page.evaluate(() => {
    const el = document.querySelector('[data-cmt="815"]');
    const b = el.getBoundingClientRect();
    return b.top > -50 && b.top < innerHeight;
  }));
  check('    with the hash cleaned up behind it', await page.evaluate(() => location.hash) === '');
  // A comment that is not there to open must not leave the app somewhere odd.
  await page.evaluate(() => { location.hash = '#comment-99999'; });
  await page.waitForTimeout(400);
  check('  a reply that is not there leaves the screen alone', await page.locator('.post').count() > 0);

  // And a post notification still lands on the post.
  await page.evaluate(p => { location.hash = '#post-' + p; }, pid);
  await page.waitForTimeout(500);
  check('a notification about a post still lands on the post',
    await page.evaluate(p => { const b = document.querySelector(`[data-post="${p}"]`).getBoundingClientRect();
      return b.top > -60 && b.top < 200; }, pid));
});

// The profile is a page about somebody, and it is the same page whoever is looking.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { go('profile'); });
  await page.waitForTimeout(500);
  check('your own profile reads as a profile, not a settings screen',
    await page.locator('.pf .nm b').count() === 1
    && /ari/i.test(await page.locator('.pf .nm span').innerText())
    && await page.locator('.pf .stats div').count() === 3);
  check('  with a way into settings rather than the settings themselves',
    await page.locator('.hdr .gear').count() === 1
    && !/Recovery codes/i.test(await page.innerText('#app')));

  // Your own profile is where you go to find your own work, so everything you posted is
  // on it whether or not anybody else can see it.
  check('  your own grid holds a post nobody else can see',
    await page.locator('.pgrid .tile').count() === 1,
    await page.locator('.pf').innerText());
  check('    unmarked, because it is not on show',
    await page.locator('.pgrid .tile .seen').count() === 0);
  check('    and none counted as on show', /^0$/.test(
    (await page.locator('.pf .stats div').last().innerText()).split('\n')[0].trim()),
    await page.locator('.pf .stats div').last().innerText());
  check('    and it says which of the two kinds a tile is',
    /only you can see/i.test(await page.locator('.pgrid .tile').first().getAttribute('aria-label')),
    await page.locator('.pgrid .tile').first().getAttribute('aria-label'));

  // A bio, once there is one.
  await page.evaluate(() => { S.profiles.u1.bio = 'Mornings before work.'; render(); });
  await page.waitForTimeout(200);
  check('  a bio shows where one is written', /Mornings before work/.test(await page.locator('.pf .bio').innerText()));

  // Settings is its own screen, and everything that was on the old profile is on it.
  await page.locator('.hdr .gear').click();
  await page.waitForTimeout(400);
  const set = await page.innerText('#app');
  check('the gear opens settings', await page.evaluate(() => S.settings) === true
    && await page.locator('.list').count() === 5);             // profile, preferences, help and safety, legal, account
  check('  carrying everything the profile used to', /Edit profile/i.test(set) && /Profile groups/i.test(set)
    && /Dark mode/i.test(set) && /Notifications/i.test(set) && /Change password/i.test(set)
    && /Email/.test(set) && /ari@example\.com/.test(set) && /Log out/i.test(set), set);
  check('  and no lock screen countdown switch on the web', !/Lock screen countdown/.test(set), set);
  // Follow Quota sits straight after Support and before Log out: three logos, each its own link
  // out of the app to the exact profile, and nothing behind the words themselves.
  const follow = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#app .li')], at = t => rows.findIndex(r => r.querySelector('.t b')?.textContent === t);
    const row = rows[at('Follow Quota')];
    return {support: at('Support'), follow: at('Follow Quota'), out: at('Log out'), tag: row && row.tagName, click: row && row.getAttribute('onclick'),
      links: row ? [...row.querySelectorAll('a')].map(a => [a.getAttribute('href'), a.target, a.rel, a.getAttribute('aria-label')].join(' ')) : []};
  });
  check('  Follow Quota comes straight after Support, and before Log out',
    follow.support >= 0 && follow.follow === follow.support + 1 && follow.out > follow.follow, JSON.stringify(follow));
  check('    with TikTok, Instagram and Facebook, each its own link out of the app', JSON.stringify(follow.links) === JSON.stringify([
    'https://www.tiktok.com/@quota.app _blank noopener noreferrer Quota on TikTok',
    'https://www.instagram.com/thequota_app/ _blank noopener noreferrer Quota on Instagram',
    'https://www.facebook.com/profile.php?id=61594829766331 _blank noopener noreferrer Quota on Facebook']), JSON.stringify(follow.links));
  await page.locator('.li.follow .t').click();
  await page.waitForTimeout(300);
  check('    and the words beside them go nowhere', follow.tag === 'DIV' && !follow.click
    && await page.evaluate(() => S.settings && !S.legal) && await page.locator('#dlg[open]').count() === 0 && page.context().pages().length === 1);
  // Whatever somebody agreed to at signup has to stay readable afterwards, or agreeing to
  // it was a box they ticked once and can never look at again.
  check('  and the documents, which have to stay reachable', /Privacy policy/i.test(set)
    && /Cookies and storage/i.test(set) && /Community guidelines/i.test(set), set);
  await page.locator('.li:has-text("Privacy policy")').click();
  await page.waitForTimeout(300);
  check('  one of which opens on its own screen', await page.evaluate(() => S.legal) === 'privacy'
    && await page.locator('.legal').count() === 1
    && await page.locator('#bar[hidden]').count() === 1);
  await page.locator('#app .back').click();
  await page.waitForTimeout(400);
  check('    and comes back to settings, not to the feed',
    await page.evaluate(() => S.legal) === null && await page.evaluate(() => S.settings) === true);
  // Notifications only get a switch where the browser can do them at all, which a headless
  // one cannot; dark mode always can, and the notifications row has its own test.
  check('  with the ones that are a yes or a no as switches',
    await page.locator('.li:has-text("Dark mode") .sw').count() === 1);
  await page.locator('.li:has-text("Dark mode")').click();
  await page.waitForTimeout(300);
  check('  and dark mode switching in place rather than opening anything',
    await page.evaluate(() => isDark()) && await page.evaluate(() => S.settings) === true
    && await page.locator('#dlg[open]').count() === 0);
  await page.evaluate(() => setTheme('light'));
  await page.locator('#app .back').click();
  await page.waitForTimeout(400);
  check('  the way back is the profile', await page.evaluate(() => S.settings) === false
    && await page.locator('.pf').count() === 1);
});

// Opening somebody from the feed, without leaving the feed.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('a name on a post is the way to their profile',
    await page.locator('.post .head .who').first().evaluate(b => b.tagName === 'BUTTON'));
  await page.locator('.post .head .who').nth(1).click();
  await page.waitForTimeout(500);
  check('  tapping it opens them', await page.locator('.pf').count() === 1
    && await page.evaluate(() => S.who) !== null);
  check('    still in the feed, not the profile tab', await page.evaluate(() => S.tab) === 'feed');
  check('    with no settings offered on somebody else', await page.locator('#app .hdr .gear').count() === 0);
  // A button shaped like a button, with an arrow on it. The muted text link that used to
  // be here was missed so reliably that people thought there was no way back at all.
  check('    and a way back', await page.locator('#app .backx').count() === 1);
  await page.locator('#app .backx').click();
  await page.waitForTimeout(400);
  check('  which returns to the feed', await page.evaluate(() => S.who) === null
    && await page.locator('.post').count() > 0);

  // And returns to where you were in it. A profile opened from twenty posts down used to
  // come back to the top, which is the whole feed to scroll through again to find your
  // place. The page is made tall enough to have a place to lose.
  await page.evaluate(() => { document.documentElement.style.minHeight = '3000px'; });
  await page.evaluate(() => scrollTo(0, 800));
  await page.waitForTimeout(150);
  // Clicked from the page rather than by Playwright, which scrolls the name into view
  // first and so moves the very place this is about.
  await page.evaluate(() => document.querySelectorAll('.post .head .who')[1].click());
  await page.waitForTimeout(400);
  check('  a profile opened part way down remembers where that was',
    await page.evaluate(() => backY[backY.length - 1]) === 800,
    String(await page.evaluate(() => backY.slice())));
  check('    and opens at the top of itself, not part way down',
    await page.evaluate(() => scrollY) === 0);
  await page.locator('#app .backx').click();
  await page.waitForTimeout(400);
  check('    and coming back puts you there', await page.evaluate(() => scrollY) === 800,
    String(await page.evaluate(() => scrollY)));
  check('      with nothing left on the stack to go back to',
    await page.evaluate(() => backY.length) === 0);

  // Dragged back rather than tapped back. The screen follows the finger and the feed is
  // already behind it, which is the whole point: you can see where you are going before
  // you have committed to going there.
  await page.evaluate(() => scrollTo(0, 800));
  await page.evaluate(() => document.querySelectorAll('.post .head .who')[1].click());
  await page.waitForTimeout(450);
  await page.mouse.move(40, 500);
  await page.mouse.down();
  await page.mouse.move(260, 504, { steps: 6 });
  const mid = await page.evaluate(() => ({
    moving: document.documentElement.classList.contains('moving'),
    shifted: /matrix\(1, 0, 0, 1, [1-9]/.test(getComputedStyle($('#app')).transform),
    ghostUp: !$('#ghost').hidden,
    ghostIsFeed: $('#ghost').querySelectorAll('[data-post]').length > 0,
    ghostAt: $('#ghost .inner').style.top,
    dimmed: +getComputedStyle($('#dim')).opacity > 0,
  }));
  check('  the profile follows the finger', mid.moving && mid.shifted, JSON.stringify(mid));
  check('    with the feed already behind it, at the place it was left',
    mid.ghostUp && mid.ghostIsFeed && mid.ghostAt === '-800px', JSON.stringify(mid));
  check('    and dimmed, so which one is on top is never in doubt', mid.dimmed, JSON.stringify(mid));
  await page.mouse.move(760, 506, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(450);
  check('  letting go past the middle of the screen leaves the profile',
    await page.evaluate(() => S.who) === null, String(await page.evaluate(() => S.who)));
  check('    landing where the feed was', await page.evaluate(() => scrollY) === 800,
    String(await page.evaluate(() => scrollY)));
  check('    with both layers put away again',
    await page.evaluate(() => $('#ghost').hidden && $('#dim').hidden
      && !document.documentElement.classList.contains('moving') && !$('#app').style.transform));

  // A short, slow drag is somebody changing their mind, and it has to fall back as
  // smoothly as it would have left or the gesture feels like a trap.
  await page.locator('.post .head .who').nth(1).click();
  await page.waitForTimeout(450);
  await page.mouse.move(40, 500);
  await page.mouse.down();
  for (const x of [50, 60, 70, 80]) { await page.mouse.move(x, 502); await page.waitForTimeout(60); }
  await page.mouse.up();
  await page.waitForTimeout(450);
  check('  a short slow drag changes nothing', await page.evaluate(() => S.who) !== null
    && await page.locator('#app .pf').count() === 1);
  check('    and tidies up after itself',
    await page.evaluate(() => $('#ghost').hidden && $('#dim').hidden && !$('#app').style.transform));
  await page.locator('#app .backx').click();
  await page.waitForTimeout(450);

  // Your own face in the feed is a way in too, and it used to be a way in with no way out:
  // the header with the gear belongs to the Profile tab, not to every look at yourself.
  await page.evaluate(() => scrollTo(0, 400));
  await page.evaluate(() => openWho(me().id));
  await page.waitForTimeout(400);
  check('  your own profile opened from the feed has a way back',
    await page.locator('#app .backx').count() === 1 && await page.locator('#app .hdr .gear').count() === 0);
  await page.locator('#app .backx').click();
  await page.waitForTimeout(400);
  check('    which also puts you back where you were',
    await page.evaluate(() => S.who) === null && await page.evaluate(() => scrollY) === 400);

  // The tab itself is the one that still carries the gear, and it is not a way back.
  await page.evaluate(() => go('profile'));
  await page.waitForTimeout(400);
  check('  the Profile tab keeps its gear and offers no way back',
    await page.locator('#app .hdr .gear').count() === 1 && await page.locator('#app .backx').count() === 0);
  await page.evaluate(() => { go('feed'); document.documentElement.style.minHeight = ''; });
  await page.waitForTimeout(300);

  // A face with no story behind it opens the profile rather than doing nothing.
  await page.evaluate(() => { S.stories = []; render(); });
  await page.waitForTimeout(200);
  await page.locator('.post .head .rg.none').nth(1).click();
  await page.waitForTimeout(450);
  check('  a face with no story behind it opens the profile too', await page.locator('.pf').count() === 1);
  await page.evaluate(() => closeWho());

  // With a story, the face is the story and the name is still the profile.
  await page.evaluate(() => { S.stories = [{id: 60, u: 'u2', kind: 'text', body: 'out early', ts: Date.now() - 36e5, style: {}}]; S.seen = []; render(); });
  await page.waitForTimeout(250);
  await page.locator('.post .head .rg.new').first().click();
  await page.waitForTimeout(350);
  check('    and a face with one opens the story instead', await page.locator('#story').isVisible());
  await page.locator('#story .who .x').click();
});

// A clip goes to the group. Putting it on your profile is a separate, deliberate tick.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await openForm(page);
  await page.waitForTimeout(400);
  const box = page.locator('#dlg input[name=onprofile]');
  await page.locator('#dlg details.pmore summary').click();   // under More, one tap away
  check('the post form offers the profile as a choice', await box.count() === 1);
  check('  which is off to begin with', !await box.isChecked());
  check('    and says what the difference is',
    /group sees it either way/i.test(await page.locator('#dlg .chk').innerText()),
    await page.locator('#dlg .chk').innerText());
  await page.evaluate(() => dlg());
  await page.waitForTimeout(300);

  // The post's own menu is how anything posted before today gets onto the grid.
  await page.locator('.post[data-post="1"] .head .more').click();   // yours: every post has one now
  await page.waitForTimeout(350);
  check("a post of your own offers to show itself on your profile",
    /show on profile/i.test(await page.locator('#dlg .menu').innerText()),
    await page.locator('#dlg .menu').innerText());
  // By what it says rather than by where it sits: the menu has more on it than it used to.
  await page.locator('#dlg .menu button', { hasText: /show on profile/i }).click();
  await page.waitForTimeout(700);
  const sent = (await page.evaluate(() => self.__edits)).filter(e => e.table === 'posts');
  check('  and ticking it saves that against the post',
    sent.length === 1 && sent[0].on_profile === true, JSON.stringify(sent));
  check('    which is what the grid is built from',
    await page.evaluate(() => S.posts.find(p => p.userId === 'u1').onProfile) === true);
  await page.evaluate(() => { go('profile'); });
  await page.waitForTimeout(700);
  check('  so it turns up in the grid', await page.locator('.pgrid .tile').count() === 1,
    String(await page.locator('.pgrid .tile').count()));
  check('    as a tile carrying what the day was worth',
    /50/.test(await page.locator('.pgrid .tile b').first().innerText()));
  // The same tile as before, now wearing the mark that says other people can see it.
  check('    and now marked as on show', await page.locator('.pgrid .tile .seen').count() === 1);
  check('      which the count above the grid agrees with', /^1$/.test(
    (await page.locator('.pf .stats div').last().innerText()).split('\n')[0].trim()));
  await page.locator('.pgrid .tile').first().click();
  await page.waitForTimeout(450);
  check('  and tapping the tile opens that one post on its own',
    await page.locator('#one').isVisible() && await page.locator('#one .post').count() === 1);
  // The clip in that layer used to be the one element on the page that never got its
  // source: watchClips() looked only inside #app, so it sat there black and a tap on it
  // had to fetch, attach and start it all at once.
  check('    with the clip given its source rather than left black',
    await page.evaluate(() => !!document.querySelector('#one video.proof')?.getAttribute('src')));
  await page.locator('#one .backx').click();
  await page.waitForTimeout(300);
  check('    with a way back out', await page.locator('#one').isHidden());

  // And taking it off again.
  await page.locator('.pgrid .tile').first().click();
  await page.waitForTimeout(400);
  await page.locator('#one .post .head .more').click();
  await page.waitForTimeout(350);
  check('  a post already on the profile offers to come off',
    /hide from profile/i.test(await page.locator('#dlg .menu').innerText()),
    await page.locator('#dlg .menu').innerText());
  await page.evaluate(() => { dlg(); closePost(); });
});

// A post opened on its own sits in a layer of its own over the screen, and everything that
// is true of a screen has to be true of it: it moves when it is dragged, it comes back when
// the drag falls short, and what is on it keeps up with the rest of the app.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => openPost(S.posts[0].id));
  await page.waitForTimeout(450);
  check('a post on its own opens over the screen', await page.locator('#one .post').count() === 1);

  // The screen underneath must not be the thing that moves. Its own back-drag works off
  // #app, so without a gesture of its own a pull here slid the feed out from under it and
  // left this sitting on top of the result.
  await page.evaluate(() => { S.who = 'u2'; backY.push(0); });
  await page.mouse.move(40, 500);
  await page.mouse.down();
  await page.mouse.move(150, 503, { steps: 5 });
  const held = await page.evaluate(() => ({
    one: /matrix\(1, 0, 0, 1, [1-9]/.test(getComputedStyle($('#one')).transform),
    app: $('#app').style.transform,
    who: S.who,
  }));
  check('  it is the post that follows the finger, not the screen behind it',
    held.one && !held.app && held.who === 'u2', JSON.stringify(held));
  await page.mouse.move(700, 505, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  check('  and a drag carried far enough closes it', await page.locator('#one').isHidden());
  check('    leaving the screen behind it exactly as it was',
    await page.evaluate(() => S.who) === 'u2');
  check('    with nothing of the drag left on it',
    await page.evaluate(() => !$('#one').style.transform && !$('#one').style.animation));
  await page.evaluate(() => { S.who = null; backY.length = 0; });

  // Falling back has to be as smooth as leaving or the gesture feels like a trap.
  await page.evaluate(() => openPost(S.posts[0].id));
  await page.waitForTimeout(450);
  await page.mouse.move(40, 500);
  await page.mouse.down();
  for (const x of [50, 62, 74, 86]) { await page.mouse.move(x, 502); await page.waitForTimeout(60); }
  await page.mouse.up();
  await page.waitForTimeout(400);
  check('  a short slow drag leaves it where it was', await page.locator('#one').isVisible()
    && await page.evaluate(() => !$('#one').style.transform));

  // It used to be drawn once and never again, so a reply written there did not appear
  // until it was closed and opened, and a like counted up everywhere except in front of you.
  const before = await page.locator('#one .clist .c').count();
  await page.evaluate(() => {
    S.comments = [...S.comments, {id: 950, postId: S.one, userId: 'u2', body: 'kept up', ts: Date.now()}];
    render();
  });
  await page.waitForTimeout(250);
  check('  and what is on it keeps up with the rest of the app',
    await page.locator('#one .clist .c').count() === before + 1
    && /kept up/.test(await page.locator('#one .clist').innerText()),
    await page.locator('#one').innerText());
  // The clip it is showing must survive that redraw, the same as one in the feed does.
  check('    without the clip it is playing being thrown away',
    await page.evaluate(() => !!document.querySelector('#one video.proof')?.getAttribute('src')));

  // A name on a post opened on its own is a way in too, and the profile used to slide in
  // underneath it: a screen change nobody could see, behind a layer still in the way.
  await page.locator('#one .head .who').first().click();
  await page.waitForTimeout(600);
  check('  a name tapped on it opens that profile in front, not behind it',
    await page.locator('#one').isHidden() && await page.evaluate(() => S.who) !== null
    && await page.locator('#app .pf').count() === 1);
  await page.locator('#app .backx').click();
  await page.waitForTimeout(500);
  await page.evaluate(() => openPost(S.posts[0].id));
  await page.waitForTimeout(450);

  // A post that goes while it is open must not leave an empty layer on screen.
  await page.evaluate(() => { const id = S.one; S.posts = S.posts.filter(p => p.id !== id);
    S.pro = {}; render(); });
  await page.waitForTimeout(250);
  check('  a post deleted while it is open closes rather than emptying',
    await page.locator('#one').isHidden() && await page.evaluate(() => S.one) === null);
});

// Proof already posted, put on a story. It goes on as a card rather than as the whole
// screen, because that is what it is: a thing lifted from somewhere else and stuck on.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.locator('.post[data-post="1"] .head .more').click();   // yours: every post has one now
  await page.waitForTimeout(350);
  check('a post of your own offers to go on your story',
    /add to story/i.test(await page.locator('#dlg .menu').innerText()),
    await page.locator('#dlg .menu').innerText());

  // The story points at the post rather than carrying a copy, so the people who can watch
  // the story have to be people who can open the post. On your profile is that exact set.
  // By name: the menu is not in a fixed order (v93 put editing the caption first).
  await page.locator('#dlg .menu button:has-text("Add to story")').click();
  await page.waitForTimeout(350);
  check('  and says first that it also goes on your profile',
    /profile/i.test(await page.locator('#dlg').innerText()), await page.locator('#dlg').innerText());
  check('    with a way to back out', await page.locator('#dlg .row button').count() === 2);
  await page.locator('#dlg .row button').first().click();       // Cancel
  await page.waitForTimeout(300);
  check('    and backing out shares nothing and changes nothing',
    await page.evaluate(() => S.posts.find(p => p.userId === 'u1').onProfile) === false
    && await page.locator('#make').isHidden());

  await page.locator('.post[data-post="1"] .head .more').click();   // yours: every post has one now
  await page.waitForTimeout(300);
  await page.locator('#dlg .menu button:has-text("Add to story")').click();
  await page.waitForTimeout(300);
  await page.locator('#dlg .row button.teal').click();
  await page.waitForTimeout(800);
  check('  going ahead puts it on the profile and opens the editor',
    await page.evaluate(() => S.posts.find(p => p.userId === 'u1').onProfile) === true
    && await page.locator('#make').isVisible());
  check('    with the post on the card, not filling it',
    await page.locator('#make .face .pcard').count() === 1
    && await page.evaluate(() => {
      const c = document.querySelector('#make .face .pcard'), f = document.querySelector('#make .face');
      return c.getBoundingClientRect().width < f.getBoundingClientRect().width * 0.92;
    }));
  check('    carrying what the post was worth',
    /50/.test(await page.locator('#make .pcard .foot em').innerText()),
    await page.locator('#make .pcard .foot').innerText());
  check('    with its clip or picture actually showing, not a black box',
    await page.evaluate(() => { const m = document.querySelector('#make .pcard .shot');
      return !!m && !!m.getAttribute('src') && (m.tagName === 'IMG' || m.autoplay); }));
  check('    and it is not a button in here, because in here it is being arranged',
    await page.evaluate(() => document.querySelector('#make .pcard').tagName) === 'DIV');

  // It drags about the card like the words and the stickers do.
  const box = await page.locator('#make .pcard').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2 - 90, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  check('    and it can be dragged where you want it',
    await page.evaluate(() => styleOf(S.draft).py) < 0.44,
    String(await page.evaluate(() => styleOf(S.draft).py)));
  check('    tilted to start with', await page.evaluate(() =>
    /rotate\(-2\.4deg\)/.test(document.querySelector('#make .pcard').style.transform)));

  // Two fingers turn it and size it: apart and a quarter turn round makes it twice the size
  // and turned ninety degrees. Pointer events by hand, because a mouse has one pointer.
  const pinch = await page.evaluate(async () => {
    const c = document.querySelector('#make .pcard'), r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = (type, id, x, y) => c.dispatchEvent(new PointerEvent(type, {pointerId: id, clientX: x, clientY: y, bubbles: true, isPrimary: id === 1, pointerType: 'touch'}));
    ev('pointerdown', 1, cx - 40, cy); ev('pointerdown', 2, cx + 40, cy);
    for (let i = 1; i <= 6; i++) {
      const a = Math.PI / 2 * i / 6, d = 40 + 40 * i / 6;
      ev('pointermove', 1, cx - d * Math.cos(a), cy - d * Math.sin(a));
      ev('pointermove', 2, cx + d * Math.cos(a), cy + d * Math.sin(a));
      await new Promise(r => setTimeout(r, 16));
    }
    ev('pointerup', 2, cx, cy + 80); ev('pointerup', 1, cx, cy - 80);
    const y = styleOf(S.draft);
    return {ps: y.ps, pr: y.pr, tf: c.style.transform};
  });
  check('    and two fingers turn it and pinch it bigger',
    Math.abs(pinch.ps - 2) < .05 && Math.abs(pinch.pr - (-2.4 + 90)) < 1, JSON.stringify(pinch));
  check('      kept where they left it', await page.evaluate(() => {
    paintDraft(); return /scale\(2/.test(document.querySelector('#make .pcard').style.transform); }));
  check('    and it has a speaker, because it has a clip on it',
    await page.locator('#make .tools .snd').count() === 1);

  await page.locator('#make .go').click();
  await page.waitForTimeout(900);
  const story = await page.evaluate(() => self.__stories.at(-1));
  check('  sharing writes the post it points at into the story',
    story && story.style && story.style.post === 1, JSON.stringify(story));
  check('    and nothing is uploaded, because the clip is already up',
    story && story.media_path === null && story.kind === 'text', JSON.stringify(story));

  // And in the viewer it is the way through to the post.
  await page.evaluate(() => openStory(S.me.id));
  await page.waitForTimeout(600);
  check('  the card is on the story when it is watched',
    await page.locator('#story .pcard').count() === 1);
  check('    turned and sized the way it was left', await page.evaluate(() =>
    /scale\(2/.test(document.querySelector('#story .pcard').style.transform)));
  check('    with its clip playing to the end rather than round and round, and a speaker',
    await page.evaluate(() => { const v = document.querySelector('#story .pcard video');
      return !v || !v.loop; }) && await page.locator('#story .who .snd').count() === 1);
  check('    as a button, above the zones that step the story on',
    await page.evaluate(() => {
      const c = document.querySelector('#story .pcard');
      return c.tagName === 'BUTTON' && +getComputedStyle(c).zIndex
        > +getComputedStyle(document.querySelector('#story .tap')).zIndex;
    }));
  await page.locator('#story .pcard').click();
  await page.waitForTimeout(600);
  check('  and tapping it opens that post rather than stepping the story on',
    await page.locator('#story').isHidden() && await page.locator('#one .post').count() === 1,
    `story hidden ${await page.locator('#story').isHidden()}, posts ${await page.locator('#one .post').count()}`);
  await page.evaluate(() => closePost());

  // A post that has gone since must not leave a hole on somebody's story.
  await page.evaluate(() => {
    S.stories = [{ id: 999, u: S.me.id, kind: 'text', body: '', style: { post: 123456 }, ts: Date.now() }];
    S.spost = {}; openStory(S.me.id);
  });
  await page.waitForTimeout(500);
  check('  a post that has gone says so rather than leaving a hole',
    /no longer here/i.test(await page.locator('#story .pcard').innerText()),
    await page.locator('#story .pcard').innerText());
  await page.evaluate(() => closeStory());
});

// ---- questioning somebody's proof
//
// The rules themselves live in the database and are checked there (test/policies.test.sql).
// What is checked here is that the app never offers what the database would refuse, and
// that an upheld flag really does take the day back — that last one is the whole point of
// the feature and it is worked out entirely in the browser.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  // Sam's post is the one that is not yours. HISTORY in the stub is all u2's.
  const other = await page.evaluate(() => S.posts.find(p => p.userId !== S.me.id).id);
  const own = await page.evaluate(() => S.posts.find(p => p.userId === S.me.id).id);
  check('the flag is on somebody else’s post',
    await page.locator(`.post[data-post="${other}"] .acts .flg`).count() === 1);
  check('  and not on your own, because you cannot question yourself',
    await page.locator(`.post[data-post="${own}"] .acts .flg`).count() === 0);
  check('  drawn as an outline until somebody uses it',
    await page.evaluate(o => {
      const s = document.querySelector(`.post[data-post="${o}"] .acts .flg svg`);
      return getComputedStyle(s).fill === 'none';
    }, other));

  // The flag is in the row every post card draws (acts), and an opened post is the same
  // card, so it is on both. Checked as something a finger can reach, not only as an element
  // in the page: nothing in the row's redesigns may cover it, shrink it or push it out of
  // the card.
  const reachable = sel => page.evaluate(sel => {
    const b = document.querySelector(sel);
    if (!b) return 'not there';
    b.scrollIntoView({block: 'center'});
    const r = b.getBoundingClientRect(), card = b.closest('.post').getBoundingClientRect();
    for (let e = b; e; e = e.parentElement) { const c = getComputedStyle(e); if (c.display === 'none' || c.visibility === 'hidden' || +c.opacity === 0) return 'hidden'; }
    if (r.width < 20 || r.height < 20) return `${r.width}x${r.height}`;
    if (r.left < card.left || r.right > card.right) return 'outside the card';
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit && b.contains(hit) ? 'ok' : `covered by ${hit && hit.outerHTML.slice(0, 60)}`;
  }, sel);
  let at = await reachable(`#app .post[data-post="${other}"] .acts .flg`);
  check('  where it can be seen and tapped, beside the reaction', at === 'ok'
    && await page.evaluate(o => !!document.querySelector(`#app .post[data-post="${o}"] .acts .react + .flg`), other), at);
  await page.evaluate(id => openPost(id), other);
  await page.waitForTimeout(600);
  at = await reachable(`#onewrap .post[data-post="${other}"] .acts .flg`);
  check('  and on the same post opened on its own', at === 'ok', at);
  await page.evaluate(() => closePost());
  await page.waitForTimeout(400);
  await page.evaluate(id => openPost(id), own);
  await page.waitForTimeout(600);
  check('    but not on your own post opened', await page.locator('#onewrap .acts .flg').count() === 0
    && await page.locator('#onewrap .acts .react').count() === 1);
  await page.evaluate(() => closePost());
  await page.waitForTimeout(400);

  await page.locator(`.post[data-post="${other}"] .acts .flg`).click();
  await page.waitForTimeout(350);
  check('  tapping it asks what is wrong rather than flagging on the spot',
    await page.locator('#dlg textarea').count() === 1);
  check('    and says the group decides', /group decides/i.test(await page.locator('#dlg').innerText()),
    await page.locator('#dlg').innerText());
  check('    and that the person it is about does not get a vote',
    /can't vote/i.test(await page.locator('#dlg').innerText()));

  // Cancel has to actually cancel. A half-written flag that goes up anyway is the worst
  // possible failure for a feature whose whole job is being fair.
  await page.locator('#dlg textarea').fill('elbows barely bent');
  await page.locator('#dlg .row button', { hasText: /cancel/i }).click();
  await page.waitForTimeout(400);
  check('  cancelling raises nothing at all',
    await page.evaluate(() => self.__flags.length) === 0
    && await page.evaluate(() => S.flags.length) === 0);

  // And an empty one is not a flag either: the reason is what everybody else votes on.
  await page.locator(`.post[data-post="${other}"] .acts .flg`).click();
  await page.waitForTimeout(300);
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(400);
  check('  and one with no reason on it does not go up either',
    await page.evaluate(() => self.__flags.length) === 0);

  await page.locator('#dlg textarea').fill('not full range, elbows barely bent');
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(1100);
  const raised = await page.evaluate(() => self.__flags.at(-1));
  check('  submitting raises it against that post, with the reason on it',
    raised && raised.post_id === other && /elbows/.test(raised.reason), JSON.stringify(raised));
  check('    and takes you straight to the thing you just started',
    await page.evaluate(() => typeof S.flag) === 'number'
    && await page.locator('#app .fbar').count() === 1);
  check('    with a clock on it, because how long is left is the whole question',
    /\d+:\d\d/.test(await page.locator('#app .fbar .clock b').innerText()),
    await page.locator('#app .fbar').innerText());
  check('    the reason the group is being asked to read',
    /elbows/.test(await page.locator('#app .why p').innerText()));
  check('    and the clip it is about', await page.locator('#app .post .reel').count() === 1);

  // Raising one is a vote, or a pair could never reach "everybody has voted".
  check('  raising it counted as agreeing with it',
    await page.evaluate(() => myVote(S.flag)?.yes) === true);
  check('    and that shows as the one you picked',
    await page.locator('#app .votes button.on').count() === 1
    && /doesn.t count/i.test(await page.locator('#app .votes button.on').innerText()));

  // Changing your mind before the result is out is not a second vote.
  await page.locator('#app .votes button', { hasText: /it counts/i }).click();
  await page.waitForTimeout(900);
  check('  you can change it while the clock is running',
    await page.evaluate(() => myVote(S.flag)?.yes) === false
    && await page.evaluate(() => self.__fvotes.filter(v => v.user_id === 'u1').length) === 1,
    JSON.stringify(await page.evaluate(() => self.__fvotes)));

  // Back out, and the post now says a question has been asked about it.
  await page.locator('#app .fbar .backx').click();
  await page.waitForTimeout(500);
  check('  the post itself says it is being questioned',
    await page.locator(`.post[data-post="${other}"] .fstrip`).count() === 1
    && /deciding/i.test(await page.locator(`.post[data-post="${other}"] .fstrip`).innerText()),
    await page.locator(`.post[data-post="${other}"] .fstrip`).innerText());
  check('    and the flag on it is filled in now, and goes to the decision',
    await page.evaluate(o => {
      const s = document.querySelector(`.post[data-post="${o}"] .acts .flg svg`);
      return getComputedStyle(s).fill !== 'none';
    }, other));
  check('  and the feed carries the way back to it',
    await page.locator('.fbar-chip').count() === 1
    && /\d+:\d\d/.test(await page.locator('.fbar-chip em').innerText()),
    await page.locator('.fbar-chip').innerText());
});

// What an upheld flag actually does, which is the whole point of the feature and is worked
// out in the browser: the amount stops counting towards the day it was posted on, so the
// day reopens and every rule written on top of the totals follows without knowing flags
// exist. Driven through a load rather than by poking S, because the filtering happens while
// the totals are being read.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const before = await page.evaluate(() => {
    const g = myGroups()[0], p = S.posts.find(x => x.userId === 'u2');
    return { g: g.id, post: p.id, day: p.day, u: p.userId,
             did: done(g, p.userId, p.metric, p.day), streak: streak(g, p.userId) };
  });
  check('a day counts what was posted on it', before.did > 0, JSON.stringify(before));

  await page.evaluate(b => {
    self.__flags.push({ id: 700, post_id: b.post, by_user: 'u1', reason: 'not full range',
      created_at: new Date().toISOString(), closes_at: new Date(Date.now() - 6e4).toISOString(),
      outcome: 'upheld', closed_at: new Date().toISOString() });
    return load();
  }, before);
  await page.waitForTimeout(900);
  const after = await page.evaluate(b => ({
    did: done(S.groups.find(g => g.id === b.g), b.u, 'pushups', b.day),
    streak: streak(S.groups.find(g => g.id === b.g), b.u),
    flagged: S.flags.length,
  }), before);
  check('  and an upheld flag takes that amount back off it',
    after.did === before.did - (await page.evaluate(b => S.posts.find(p => p.id === b.post)?.amount ?? 0, before)),
    `${before.did} -> ${after.did}`);
  check('    which is what reopens the day rather than anything special-casing a streak',
    after.streak <= before.streak, `${before.streak} -> ${after.streak}`);
  check('  the post is not deleted: the group can still watch what it decided about',
    await page.locator(`.post[data-post="${before.post}"] .reel`).count() === 1);
  check('    and it says what was decided',
    /needs redoing/i.test(await page.locator(`.post[data-post="${before.post}"] .fstrip`).innerText()),
    await page.locator(`.post[data-post="${before.post}"] .fstrip`).innerText());

  // A decision reached is not a clock any more.
  await page.locator(`.post[data-post="${before.post}"] .fstrip`).click();
  await page.waitForTimeout(500);
  check('  opening it shows the verdict rather than a vote',
    await page.locator('#app .verdict').count() === 1
    && await page.locator('#app .votes').count() === 0,
    await page.locator('#app').innerText().then(t => t.slice(0, 200)));
  check('    with no clock left running on it',
    await page.evaluate(() => !!tickTimer) === false);
});

// How much to take off (schema v69): the stepper starts at the whole post, minus lowers it,
// plus is gray at the top, and a typed number is clamped. An upheld flag for part of a post
// takes that part off the day and leaves the rest counting.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const other = await page.evaluate(() => S.posts.find(p => p.userId !== S.me.id && p.amount >= 3));
  await page.locator(`.post[data-post="${other.id}"] .acts .flg`).click();
  await page.waitForTimeout(350);
  const cut = page.locator('#dlg .fcut input');
  const [minus, plus] = [page.locator('#dlg .fcut button').nth(0), page.locator('#dlg .fcut button').nth(1)];
  check('the flag sheet asks how much to remove, starting at the whole post',
    await cut.count() === 1 && +(await cut.inputValue()) === other.amount
    && new RegExp(`${other.metric} of ${other.amount}`).test(await page.locator('#dlg .fcut').innerText()),
    await page.locator('#dlg').innerText());
  check('  with plus gray at the most there is', await plus.isDisabled()
    && await plus.evaluate(b => getComputedStyle(b).backgroundColor) !== await minus.evaluate(b => getComputedStyle(b).backgroundColor));
  await minus.click(); await minus.click();
  check('  minus lowers it one at a time, and plus comes back', +(await cut.inputValue()) === other.amount - 2 && !(await plus.isDisabled()));
  await cut.fill('0'); await cut.blur();
  check('  a typed number under 1 is 1', +(await cut.inputValue()) === 1 && await minus.isDisabled());
  await cut.fill('99999'); await cut.blur();
  check('  and one over the post is the post', +(await cut.inputValue()) === other.amount && await plus.isDisabled());
  await cut.fill('2'); await cut.blur();
  await page.locator('#dlg textarea').fill('only two were real');
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(1100);
  const raised = await page.evaluate(() => self.__flags.at(-1));
  check('  submitting sends how much', raised && raised.amount === 2 && raised.post_id === other.id, JSON.stringify(raised));
  check('  and the screen it opens says what is being asked', /remove 2 of/i.test(await page.locator('#app .why').innerText()),
    await page.locator('#app .why').innerText());

  // Decided: only the 2 comes off.
  const before = await page.evaluate(o => done(S.groups.find(g => g.id === o.groupId), o.userId, o.metric, o.day), other);
  await page.evaluate(() => { const f = self.__flags.at(-1); f.outcome = 'upheld'; f.closed_at = new Date().toISOString(); return load(); });
  await page.waitForTimeout(900);
  const after = await page.evaluate(o => done(S.groups.find(g => g.id === o.groupId), o.userId, o.metric, o.day), other);
  check('  an upheld flag for 2 takes 2 off the day, not the whole post', after === before - 2, `${before} -> ${after}`);
  check('    and says so', /2 of \d+/i.test(await page.locator('#app .verdict').innerText()),
    await page.locator('#app .verdict').innerText());
});

// A post of 1 has nothing to split: no stepper, and the flag is the whole post.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  check('a post with nothing to split gets no stepper', await page.evaluate(() => {
    const p = S.posts.find(x => x.userId !== S.me.id);
    return cutField({...p, amount: 1}) === '' && cutField({...p, amount: 0}) === '' && cutField(p) !== '';
  }));
  // Before the SQL has run there is no column, and the flag still goes up, whole.
  const other = await page.evaluate(() => S.posts.find(p => p.userId !== S.me.id && p.amount >= 3).id);
  await page.evaluate(() => { self.__noFlagAmount = true; });
  await page.locator(`.post[data-post="${other}"] .acts .flg`).click();
  await page.waitForTimeout(350);
  await page.locator('#dlg .fcut button').nth(0).click();
  await page.locator('#dlg textarea').fill('not all of them');
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(1100);
  const raised = await page.evaluate(() => self.__flags.at(-1));
  check('  with no amount column yet, the flag goes up as the whole post', raised && raised.post_id === other && raised.amount === undefined,
    JSON.stringify(raised));
});

// A flag against you: you are told, and you do not get a vote on your own.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => {
    const p = S.posts.find(x => x.userId === S.me.id);
    self.__flags.push({ id: 701, post_id: p.id, by_user: 'u2', reason: 'looked short to me',
      created_at: new Date().toISOString(), closes_at: new Date(Date.now() + 3 * 3600e3).toISOString(),
      outcome: null, closed_at: null });
    self.__fvotes.push({ flag_id: 701, user_id: 'u2', agree: true });
    return load();
  });
  await page.waitForTimeout(900);
  check('a flag against your own post says so in the feed',
    await page.locator('.fbar-chip.mine').count() === 1
    && /your proof is being questioned/i.test(await page.locator('.fbar-chip').innerText()),
    await page.locator('.fbar-chip').innerText());
  await page.locator('.fbar-chip').click();
  await page.waitForTimeout(600);
  check('  and opening it offers no vote, because you do not get one',
    await page.locator('#app .votes').count() === 0
    && /do not get a vote/i.test(await page.innerText('#app')),
    await page.innerText('#app'));
  check('    but does show what was said about it',
    /looked short to me/.test(await page.locator('#app .why p').innerText()));

  // A notification about one lands on it, not near it.
  await page.evaluate(() => { S.flag = null; render(); location.hash = '#flag-701'; });
  await page.waitForTimeout(600);
  check('  a notification about a flag opens that flag',
    await page.evaluate(() => S.flag) === 701 && await page.locator('#app .why').count() === 1);
  check('    and leaves a way back out of it',
    await page.locator('#app .fbar .backx').count() === 1);
  await page.locator('#app .fbar .backx').click();
  await page.waitForTimeout(500);
  check('    which goes back to the feed', await page.evaluate(() => S.flag) === null);

  // Once every one has been decided, the bar says so and can be put away for good.
  await page.evaluate(() => { S.flags.forEach(f => { f.outcome = 'upheld'; f.closedAt = Date.now(); }); S.tab = 'feed'; render(); });
  await page.waitForTimeout(300);
  check('  a decided flag\'s bar has an X',
    /decision came in/i.test(await page.locator('.fbar-chip').innerText()) && await page.locator('.fbar-x').count() === 1);
  await page.locator('.fbar-x').click();
  await page.waitForTimeout(300);
  check('    which takes it away, remembered on this phone',
    await page.locator('.fbar-chip').count() === 0
    && await page.evaluate(() => S.flags.every(f => JSON.parse(localStorage.flagsGone).includes(f.id))));
  await page.evaluate(() => render()); await page.waitForTimeout(200);
  check('    and it stays away', await page.locator('.fbar-chip').count() === 0);
});

// A project where the v27 block has not been run. The tables are not there, and the app has
// to come up without the feature rather than not come up.
await withPage({ ...NO_WHEEL, noFlagTables: true }, async page => {
  await settle(page);
  check('without the schema block the app still loads', await page.isVisible('#bar')
    && await page.locator('.post').count() > 0);
  check('  with no error banner over it', await page.isHidden('#err'),
    await page.isHidden('#err') ? '' : await page.locator('#err').innerText());
  check('  and no flag offered on anything', await page.locator('.acts .flg').count() === 0);
  check('  and nothing in the feed about it', await page.locator('.fbar-chip').count() === 0);
});

// ---- talking to each other
await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  check('the feed carries a way into the chats', await page.locator('.hdr .chatbtn').count() === 1);
  check('  with nothing on it when nothing is waiting',
    await page.locator('.hdr .chatbtn i').count() === 0);

  await page.locator('.hdr .chatbtn').click();
  await page.waitForTimeout(600);
  check('a group has a chat whether anything has been said in it or not',
    await page.locator('.crow').count() === 1
    && /Mornings/.test(await page.locator('.crow').innerText()),
    await page.locator('#app').innerText());

  await page.locator('.crow').click();
  await page.waitForTimeout(600);
  check('  opening it gives you somewhere to type', await page.locator('.csend [name=body]').count() === 1);
  // The status bar is translucent and the page runs under it. Every header pads past it;
  // this one did not, and the name and the way back sat under the clock. Read off the
  // stylesheet rather than the box, because a desktop browser has no notch to measure.
  // The whole declaration block as text: a shorthand carrying env() is not broken into its
  // longhands by the browser, so asking for padding-top on its own comes back empty.
  const rule = sel => page.evaluate(s => {
    const r = [...document.styleSheets].flatMap(ss => { try { return [...ss.cssRules]; } catch (e) { return []; } })
      .find(x => x.selectorText === s);
    return r ? { css: r.style.cssText, pos: r.style.position } : null;
  }, sel);
  const cbar = await rule('.cbar'), fbar = await rule('.fbar'), backx = await rule('#app > .backx');
  check('  the bar at the top sits below the notch',
    cbar && /safe-area-inset-top/.test(cbar.css), JSON.stringify(cbar));
  check('    and so does the one on a flag', fbar && /safe-area-inset-top/.test(fbar.css), JSON.stringify(fbar));
  check('    and a back button on its own at the top of a screen',
    backx && /margin-top:.*safe-area-inset-top/.test(backx.css), JSON.stringify(backx));
  // A conversation is a column the height of the screen, and only the lines in it scroll.
  // Nothing sticky, nothing fixed: a sticky bar stops sticking the moment its screen is
  // transformed or lifted into the ghost, which is what was glitching the way out.
  await page.evaluate(() => {
    S.msgs = Array.from({ length: 40 }, (_, i) => ({ id: 9000 + i, groupId: 1, a: null, b: null,
      userId: i % 2 ? 'u1' : 'u2', body: `line ${i}`, ts: Date.now() - (40 - i) * 6e4 }));
    render();
  });
  await page.waitForTimeout(300);
  const col = await page.evaluate(() => {
    const m = document.querySelector('#msgs'), bar = document.querySelector('.cbar'), box = document.querySelector('.csend');
    const cs = getComputedStyle(m);
    const before = bar.getBoundingClientRect().top;
    m.scrollTop = 0;
    return { scrolls: cs.overflowY === 'auto' && m.scrollHeight > m.clientHeight,
      atEndFirst: m.scrollHeight - m.clientHeight - (m.scrollTop) >= 0,   // was scrolled to the end before we moved it
      barStill: bar.getBoundingClientRect().top === before,
      barSticky: getComputedStyle(bar).position === 'sticky', boxFixed: getComputedStyle(box).position === 'fixed',
      pageScrolls: document.documentElement.scrollHeight > innerHeight + 1,
      boxBelow: box.getBoundingClientRect().top >= m.getBoundingClientRect().bottom - 1 };
  });
  check('  a long conversation scrolls inside its own box, not the page',
    col.scrolls && !col.pageScrolls, JSON.stringify(col));
  check('    with the name and the way back held still above it, and nothing sticky or fixed to do it',
    col.barStill && !col.barSticky && !col.boxFixed && col.boxBelow, JSON.stringify(col));
  check('    and the tab bar put away for it, faded rather than gone',
    await page.evaluate(() => !$('#bar').hidden && $('#bar').classList.contains('away')));
  await page.evaluate(() => { S.msgs = []; render(); });
  await page.waitForTimeout(200);
  check('    and says who can read it',
    /everyone in the group/i.test(await page.locator('#app .msgs').innerText()),
    await page.locator('#app .msgs').innerText());

  const box = page.locator('.csend [name=body]');
  await box.fill('who is doing the 6am one');
  await page.evaluate(() => { self.__stall = new Promise(r => { self.__go = r; }); });
  await page.locator('.csend button.primary').click();
  await page.waitForTimeout(250);
  check('  a line shows before the write comes back',
    /6am one/.test(await page.locator('#app .msgs').innerText()));
  check('    emptying the box it was typed into', await box.inputValue() === '',
    JSON.stringify(await box.inputValue()));
  check('    and offering nothing to react to until it has really landed',
    await page.evaluate(() => !document.querySelector('.m.pending .say').onclick));
  await page.evaluate(() => { const g = self.__go; self.__stall = null; g(); });
  await page.waitForTimeout(900);
  const sent = await page.evaluate(() => self.__msgs.at(-1));
  check('  and it is written against the group, not a pair',
    sent && sent.group_id === 1 && sent.a === null && /6am one/.test(sent.body), JSON.stringify(sent));

  // A conversation redraws itself every few seconds, so a redraw must never take what
  // somebody is in the middle of writing — the same fault as the comment box, in the one
  // place it would happen without anybody touching anything.
  await box.fill('half a thought');
  await page.evaluate(() => { document.querySelector('#app .csend [name=body]').focus(); render(); });
  await page.waitForTimeout(250);
  check('  a redraw does not take a half-written message',
    await box.inputValue() === 'half a thought', JSON.stringify(await box.inputValue()));
  check('    and leaves the caret where it was',
    await page.evaluate(() => document.activeElement === document.querySelector('#app .csend [name=body]')));
  await box.fill('');

  // Reacting to one, which is the same gesture as reacting to a post.
  await page.locator('#app .m .say').last().click();
  await page.waitForTimeout(300);
  check('  tapping a line offers a reaction', await page.locator('#app .m .reactpick:not(.opts)').count() === 1);
  // Put away by tapping anywhere that is not it, which is what tapping away from an open
  // thing means everywhere else on a phone. It used to want the same message tapped again.
  // A tap where a finger would land, not a click on a particular element: since v93 a
  // sheet of nothing sits behind an open tray (Safari reports no tap on anything that is
  // not itself clickable), so the tap lands on that and it is what puts the tray away.
  { const b = await page.locator('#app .cbar').boundingBox(); await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2); }
  await page.waitForTimeout(200);
  check('    and tapping anywhere else puts it away',
    await page.locator('#app .m .reactpick').count() === 0);
  await page.locator('#app .m .say').last().click();
  await page.waitForTimeout(250);
  check('    while tapping the tray itself leaves it up',
    await page.locator('#app .m .reactpick:not(.opts)').count() === 1);
  // What you answer a message with is not what you answer a post with: a post gets cheers,
  // a line in a conversation gets agreeing with it or not.
  const quick = await page.locator('#app .m .reactpick:not(.opts) button').allInnerTexts();
  const under = await page.locator('#app .m .reactpick.opts button').allInnerTexts();
  check('    and under the line, what else can be done with it', under.join('|') === 'Reply|Copy|Edit|Delete',
    JSON.stringify(under));
  check('    with answers a conversation actually takes',
    quick.includes('❤️') && quick.includes('👍') && quick.includes('👎') && !quick.includes('💪'),
    JSON.stringify(quick));
  check('      and a way to anything else', quick.includes('+'));

  // The + opens the rest in the same tray rather than a sheet over the conversation.
  await page.locator('#app .m .reactpick .more').click();
  await page.waitForTimeout(250);
  const all = await page.locator('#app .m .reactpick:not(.opts) button').allInnerTexts();
  check('    which opens the rest in place, and scrolls',
    all.length > 20 && !all.includes('+')
    && await page.evaluate(() => getComputedStyle(document.querySelector('#app .m .reactpick')).overflowX === 'auto'),
    `${all.length} to pick from`);
  check('      still offering the quick ones first', all[0] === '❤️', JSON.stringify(all.slice(0, 3)));

  await page.locator('#app .m .reactpick:not(.opts) button').first().click();
  await page.waitForTimeout(700);
  check('    and picking one sticks it on',
    await page.locator('#app .m .mrx button').count() === 1
    && await page.evaluate(() => self.__mreacts.length) === 1,
    JSON.stringify(await page.evaluate(() => self.__mreacts)));
  // Tapping the reaction under the line does not take it back: it opens the menu, with the
  // one that is yours marked, and tapping it there is what removes it.
  await page.locator('#app .m .mrx button').first().click();
  await page.waitForTimeout(400);
  const marked = await page.locator('#app .m .reactpick:not(.opts) button.on').allInnerTexts();
  check('    tapping it under the line keeps it, and opens the menu instead',
    await page.evaluate(() => self.__mreacts.length) === 1 && await page.locator('#app .m .reactpick.opts').count() === 1,
    JSON.stringify(await page.evaluate(() => self.__mreacts)));
  check('      with the one you picked marked as yours', marked.length === 1 && marked[0] === '❤️', JSON.stringify(marked));
  // One each, as in Messages: picking another swaps it rather than adding a second.
  await page.locator('#app .m .reactpick:not(.opts) button:has-text("👍")').click();
  await page.waitForTimeout(700);
  check('      picking another one swaps it for the first, rather than adding to it',
    await page.locator('#app .m .mrx button').count() === 1
    && JSON.stringify(await page.evaluate(() => self.__mreacts.map(r => r.emoji))) === '["👍"]',
    JSON.stringify(await page.evaluate(() => self.__mreacts)));
  await page.locator('#app .m .mrx button').first().click();
  await page.waitForTimeout(400);
  await page.locator('#app .m .reactpick:not(.opts) button.on').click();
  await page.waitForTimeout(700);
  check('      and tapping it there takes it back',
    await page.locator('#app .m .mrx button').count() === 0 && await page.evaluate(() => self.__mreacts.length) === 0,
    JSON.stringify(await page.evaluate(() => self.__mreacts)));

  // Answering a line: from the menu, then from a swipe.
  await page.locator('#app .m .say').last().click();
  await page.waitForTimeout(250);
  await page.locator('#app .m .reactpick.opts button:has-text("Reply")').click();
  await page.waitForTimeout(300);
  check('  Reply puts what it answers over the box', /replying to/i.test(await page.locator('#app .replying').innerText())
    && /6am one/.test(await page.locator('#app .replying').innerText()), await page.locator('#app .replying').innerText().catch(() => ''));
  check('    and gives the box the keyboard', await page.evaluate(() => document.activeElement === document.querySelector('#app .csend [name=body]')));
  const answered = await page.evaluate(() => S.mreply && S.mreply.id);
  await page.locator('.csend [name=body]').fill('me, probably');
  await page.locator('.csend button.primary').click();
  await page.waitForTimeout(900);
  const reply = await page.evaluate(() => self.__msgs.at(-1));
  check('  the reply is sent pointing at what it answers', reply && reply.reply_to === answered && /probably/.test(reply.body),
    JSON.stringify(reply));
  check('    the bar goes once it is sent', await page.locator('#app .replying').count() === 0);
  check('    and the reply shows what it answered above it',
    await page.locator('#app .cquote').count() === 1 && /6am one/.test(await page.locator('#app .cquote').innerText()));
  // A swipe to the right on a line does the same, and does not go back a screen.
  { const b = await page.locator('#app .m .say').first().boundingBox();
    await page.mouse.move(b.x + 20, b.y + b.height / 2); await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(b.x + 20 + i * 10, b.y + b.height / 2); await page.waitForTimeout(16); }
    await page.mouse.up(); await page.waitForTimeout(400); }
  check('  swiping a line to the right answers it', await page.locator('#app .replying').count() === 1
    && await page.evaluate(() => S.chat) !== 'list', await page.evaluate(() => JSON.stringify(S.mreply)));
  check('    without opening the menu on the way', await page.locator('#app .m .reactpick').count() === 0);
  await page.locator('#app .replying button').click();
  await page.waitForTimeout(250);
  check('    and the X next to it lets it go', await page.locator('#app .replying').count() === 0);
  // Holding opens the same menu as a tap.
  await hold(page, page.locator('#app .m .say').first());
  check('  holding a line opens the reactions and the menu under it',
    await page.locator('#app .m .reactpick:not(.opts)').count() === 1 && await page.locator('#app .m .reactpick.opts').count() === 1);
  { const b = await page.locator('#app .cbar').boundingBox(); await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2); }
  await page.waitForTimeout(200);

  // Back to the list, because that is where this was opened from.
  await page.locator('#app .cbar .backx').click();
  await page.waitForTimeout(600);
  check('  and the way back is the list it was opened from',
    await page.evaluate(() => S.chat) === 'list' && await page.locator('.crow').count() >= 1);
  check('    with the last thing said on the row',
    /probably/.test(await page.locator('.crow').first().innerText()),
    await page.locator('.crow').first().innerText());
});

// Answering a comment: the Reply under it, where the answer sits, and the menu on somebody
// else's, which has no delete on it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const pid = await page.evaluate(() => {
    const p = S.posts[0];
    self.__cmts.push({id: 801, post_id: p.id, user_id: 'u2', body: 'first!', created_at: new Date(Date.now() - 60e3).toISOString()});
    return p.id;
  });
  await page.evaluate(() => load());
  await page.waitForTimeout(700);
  const post = page.locator(`#app .post[data-post="${pid}"]`);
  await post.locator('.clist .creply').first().click();
  await page.waitForTimeout(300);
  check('Reply under a comment says who the answer is to',
    /replying to/i.test(await post.locator('.replying').innerText()) && /sam/i.test(await post.locator('.replying').innerText()),
    await post.locator('.replying').innerText().catch(() => ''));
  check('  and gives its box the keyboard', await page.evaluate(id =>
    document.activeElement === document.querySelector(`#app .post[data-post="${id}"] .cin [name=body]`), pid));
  await post.locator('.cin [name=body]').fill('second');
  await post.locator('.cin button.primary').click();
  await page.waitForTimeout(900);
  const sent = await page.evaluate(() => self.__cmts.at(-1));
  check('  the answer is saved pointing at the comment it answers', sent && sent.reply_to === 801 && sent.body === 'second',
    JSON.stringify(sent));
  check('  and sits indented under it', await post.locator('.clist .c.reply').count() === 1
    && (await post.locator('.clist .c').allInnerTexts()).map(t => t.includes('first!') ? 'top' : t.includes('second') ? 'reply' : '?').join() === 'top,reply');
  // Answering the answer names who it is to, since it is not the one right above it.
  await post.locator('.clist .c.reply .creply').click();
  await page.waitForTimeout(250);
  await post.locator('.cin [name=body]').fill('third');
  await post.locator('.cin button.primary').click();
  await page.waitForTimeout(900);
  check('  a reply to a reply stays in the same thread, naming who it answers',
    await post.locator('.clist .c.reply').count() === 2 && /@ari/.test(await post.locator('.clist .c.reply').last().innerText()),
    await post.locator('.clist').innerText());
  await hold(page, post.locator('.clist .c').first());
  const opts = await post.locator('.clist .reactpick.opts button').allInnerTexts();
  check('  holding somebody else\'s comment has no delete in it, but can report it', opts.join('|') === 'Reply|Copy|Report', JSON.stringify(opts));
});

// A clip kept through redraws: the same element stays, an old link gets a fresh one rather
// than the error, and only a fresh link failing too says the clip could not be loaded.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const out = await page.evaluate(async () => {
    const v = document.querySelector('#app .post video.proof');
    if (!v) return {none: true};
    v.__mine = 1;
    const pid = +v.closest('.post').dataset.post;
    // Not just the same element afterwards: never out of the page at all, which is what
    // makes an iPhone throw away the frame and decode the clip again.
    let pulled = 0;
    const watch = new MutationObserver(rs => rs.forEach(r => r.removedNodes.forEach(n => {
      if (n === v || (n.contains && n.contains(v))) pulled++; })));
    watch.observe(document.querySelector('#app'), {childList: true, subtree: true});
    render(); render();
    S.comments = [...S.comments, {id: 991, postId: pid, userId: 'u2', body: 'nice', ts: Date.now()}]; render();
    await new Promise(r => setTimeout(r, 0));
    watch.disconnect();
    const same = document.querySelector(`#app .post[data-post="${pid}"] video.proof`).__mine === 1 && pulled === 0;
    self.__resigned = 0;
    v.dataset.retried = 'https://old.example/expired';     // retried once, long ago, on a link since replaced
    v.setAttribute('src', 'https://old.example/also-old');
    await clipBust(v, pid);
    // The stub's links cannot really play, so what matters is that it asked for a fresh one
    // and put it on, rather than going straight to the message.
    const resignedOnce = self.__resigned === 1 && v.getAttribute('src') === v.dataset.retried && !!v.dataset.retried;
    await clipBust(v, pid);                                  // and now the fresh one fails as well
    return {same, resignedOnce, bustAfter: v.closest('.reel').classList.contains('bust'), resigned: self.__resigned};
  });
  check('a redraw keeps the very same clip element on screen', out.same, JSON.stringify(out));
  check('  a clip on an old link gets a fresh one instead of the error', out.resignedOnce, JSON.stringify(out));
  check('    and only a fresh link failing too says it could not be loaded', out.bustAfter && out.resigned === 1, JSON.stringify(out));
});

// ---- your own streak leads; the crew's run is a bonus; forfeits, owed and paid
// A history for both members of the group, with two misses in one month for whoever the
// case names: the pass takes the first, the second is owed.
const history = (page, who, onlyCovered = false) => page.evaluate(([names, one]) => {
  const d = i => { const x = new Date(); x.setDate(x.getDate() - i); return x.toLocaleDateString('en-CA'); };
  let i = 1; while (d(i).slice(0, 7) !== d(i + 1).slice(0, 7)) i++;    // two days in one month
  try { localStorage.milestone = '100000'; } catch (e) {}              // no celebration in the way
  S.totals = S.totals.filter(t => t.g !== 1);
  for (const u of ['u1', 'u2']) for (let n = 0; n < 38; n++) {
    if (names.includes(u) && ((!one && n === i) || n === i + 1)) continue;
    S.totals.push({g: 1, u, d: d(n), m: 'pushups', n: 50});
  }
  render();
  return {owed: d(i), covered: d(i + 1)};
}, [who, onlyCovered]);

await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  const miss = await history(page, ['u1'], true);      // one miss, which the pass covers
  await page.waitForTimeout(200);
  const hdr = await page.locator('#app .hdr').innerText();
  check('the group screen leads with your own streak', /day streak/i.test(hdr) && /yours, in this crew/i.test(hdr)
    && await page.locator('#app .hdr .big .num').innerText() === String(await page.evaluate(() => streak(S.groups[0], me().id))), hdr);
  check('  your pass is said to have carried you over the day it covered', /your pass covered/i.test(hdr), hdr);
  check('  and the crew\'s run is a bonus line under it', /^Crew bonus:/.test((await page.locator('#app .crewline').innerText()).trim())
    && !/group streak|nobody has a run/i.test(hdr), hdr);
  const rowFirst = await page.evaluate(() => { const r = document.querySelector('#app .mrow'); return r && r.firstElementChild.classList.contains('pst'); });
  const sizes = await page.evaluate(() => { const r = document.querySelector('#app .mrow');
    return [parseFloat(getComputedStyle(r.querySelector('.pst b')).fontSize), parseFloat(getComputedStyle(r.querySelector('.grow b')).fontSize)]; });
  check('  each member row leads with their streak, bigger than their name', rowFirst && sizes[0] > sizes[1], JSON.stringify(sizes));
  check('  a day one person missed is not the group failing', !/failed|broke|ruined/i.test(await page.innerText('#app')));
  void miss;
});

// Whoever made the group sets the forfeit, from Edit group, with a few to pick from.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { openGroup(1); manageDlg(1); }); await page.waitForTimeout(300);
  await page.locator('#dlg button:has-text("Edit group")').click(); await page.waitForTimeout(250);
  check('setting a forfeit offers a few to pick from', await page.locator('#dlg .sugg .chip').count() === 4);
  check('  and says it is never money', /never money/i.test(await page.locator('#dlg').innerText()));
  await page.locator('#dlg .sugg .chip:has-text("buys coffee")').click();
  await page.locator('#dlg form button.primary').click(); await page.waitForTimeout(900);
  check('  picking one saves it on the group', await page.evaluate(() => (self.__gforfeit[1] || {}).forfeit) === 'buys coffee',
    await page.evaluate(() => JSON.stringify(self.__gforfeit)));
  check('  and the group says what it is', /Forfeit: buys coffee/.test(await page.innerText('#app .card')));
});
await withPage({ ...SIGNED_IN, groupBy: 'u2' }, async page => {
  await settle(page);
  await page.evaluate(() => manageDlg(1)); await page.waitForTimeout(250);
  check('somebody who does not own the group gets no Delete group', await page.locator('#dlg button:has-text("Delete group")').count() === 0
    && await page.locator('#dlg button:has-text("Leave group")').count() === 1);
  await page.locator('#dlg button:has-text("Edit group")').click(); await page.waitForTimeout(250);
  check('  and no forfeit to set', await page.locator('#dlg input[name=forfeit]').count() === 0);
});

// Owed: kindly, per day, and marked paid by somebody else.
await withPage({ ...SIGNED_IN, forfeit: 'buys coffee', forfeitDays: 12 }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  const miss = await history(page, ['u1', 'u2']);
  // The load already noted what the starting data owed; this is about the history above.
  await page.evaluate(() => { self.__settle.length = 0; S.settle = []; render(); return noteForfeits(); }); await page.waitForTimeout(300);
  const noted = await page.evaluate(() => self.__settle.map(r => `${r.user_id}:${r.day}:${r.settled_at ? 'paid' : 'owed'}`).sort());
  check('the group is told once for each day somebody owes, and not for the day the pass covered',
    JSON.stringify(noted) === JSON.stringify([`u1:${miss.owed}:owed`, `u2:${miss.owed}:owed`]), JSON.stringify(noted));
  const owed = await page.locator('#app .owed').innerText();
  check('  the Owed list names who owes what', /Sam owes: buys coffee/.test(owed) && /You owe: buys coffee/.test(owed), owed);
  check('  with a Paid for somebody else and none for yourself', await page.locator('#app .owed button:has-text("Paid")').count() === 1);
  await page.locator('#app .owed button:has-text("Paid")').click(); await page.waitForTimeout(400);
  const paid = await page.evaluate(() => self.__settle.find(r => r.user_id === 'u2' && r.settled_at));
  check('  marking it paid writes who marked it', paid && paid.settled_by === 'u1' && !!paid.settled_at, JSON.stringify(paid));
  check('    and it leaves the list, staying in the history under it', !/Sam owes/.test(await page.locator('#app .owed').innerText())
    && /Paid: Sam/.test(await page.locator('#app .owed').innerText()), await page.locator('#app .owed').innerText());
  await page.evaluate(() => { closeGroup(); go('feed'); }); await page.waitForTimeout(400);
  check('  and your own home screen says what you owe, in one line', /You owe: buys coffee/.test(await page.locator('#app .owe').innerText()));
});
// The other side of it: Sam sees what Ari owes, and can mark it paid; not his own.
await withPage({ session: { user: { id: 'u2' } }, forfeit: 'buys coffee', forfeitDays: 12 }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  await history(page, ['u1']);
  const owed = await page.locator('#app .owed').innerText();
  check('a second account sees what the first one owes', /Ari owes: buys coffee/.test(owed), owed);
  await page.locator('#app .owed button:has-text("Paid")').click(); await page.waitForTimeout(400);
  const paid = await page.evaluate(() => self.__settle.find(r => r.user_id === 'u1' && r.settled_at));
  check('  and marks it paid', paid && paid.settled_by === 'u2', JSON.stringify(paid));
});
// A database without forfeits yet: the app carries on, and offers nothing it cannot do.
await withPage({ ...SIGNED_IN, noForfeits: true, forfeit: 'buys coffee' }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { openGroup(1); groupDlg(S.groups.find(x => x.id === 1)); }); await page.waitForTimeout(300);
  check('without forfeits in the database the group screen still draws', await page.locator('#app .mrow').count() === 2);
  check('  with no forfeit offered, owed or shown', await page.locator('#dlg input[name=forfeit]').count() === 0
    && await page.locator('#app .owed, #app .forfeitline').count() === 0);
  check('  and nothing said about it', alerts.length === 0, alerts.join(' | '));
});

// A private one, the pair it is stored as, and what the filter says about language it
// turns away.
await withPage({ ...NO_WHEEL, friends: true }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => go('friends'));
  await page.waitForTimeout(600);
  check('a friend can be messaged from the friends list',
    await page.locator('#app .list .row .msg').count() === 1);
  await page.locator('#app .list .row .msg').click();
  await page.waitForTimeout(600);
  check('  which opens a chat with only the two of you in it',
    /only you and/i.test(await page.locator('#app .msgs').innerText()),
    await page.locator('#app .msgs').innerText());
  await page.locator('.csend [name=body]').fill('see you tomorrow');
  await page.locator('.csend button.primary').click();
  await page.waitForTimeout(900);
  const dm = await page.evaluate(() => self.__msgs.at(-1));
  check('  and it is stored as the pair, sorted, the way a friendship is',
    dm && dm.group_id === null && dm.a === 'u1' && dm.b === 'u2', JSON.stringify(dm));

  // Language the filter turns away, said back without being said back. The word is taken
  // out of the page at run time rather than written here, which is the same reason the
  // notice does not quote it: nobody needs it on the screen to know which one it was.
  const swear = await page.evaluate(() => (BAD.swear.word || [])[0] || (BAD.swear.any || [])[0]);
  alerts.length = 0;
  await page.locator('.csend [name=body]').fill(`well ${swear} then`);
  await page.locator('.csend button.primary').click();
  await page.waitForTimeout(500);
  const said = alerts.join(' | ');
  check('  language the filter turns away is refused', /can(no|')t go on Quota/i.test(said), said);
  check('    without repeating the word back at you', !said.toLowerCase().includes(swear),
    said.replace(new RegExp(swear, 'ig'), '***'));
  check('      while still saying which kind it was', /swear word/i.test(said), said);
  check('    and nothing was sent', await page.evaluate(() => self.__msgs.length) === 1,
    String(await page.evaluate(() => self.__msgs.length)));
  await page.locator('.csend [name=body]').fill('');

  // Back out of a conversation is always the hub, however it was reached; back out of the
  // hub is wherever you were before any of it. Opened from Friends, that is Friends.
  await page.locator('#app .cbar .backx').click();
  await page.waitForTimeout(600);
  check('  back out of it is the hub, even though it was opened from Friends',
    await page.evaluate(() => S.chat) === 'list' && await page.locator('.crow').count() >= 1);
  await page.locator('#app > .backx').click();
  await page.waitForTimeout(600);
  check('    and back out of the hub is Friends, where this started',
    await page.evaluate(() => S.chat) === null && await page.evaluate(() => S.tab) === 'friends'
    && await page.evaluate(() => backY.length) === 0);
});

// ---- every way back, and that it lands where you were
//
// A screen that opens over the feed has to have a way back that puts you where you were —
// not at the top of the feed, and not one screen short. Every stacked screen, every back
// control on it, from a feed scrolled well down, and the scroll checked on landing.
await withPage({ ...NO_WHEEL, manyPosts: 12, friends: true }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const other = await page.evaluate(() => S.posts.find(p => p.userId !== S.me.id).id);
  await page.evaluate(o => {
    self.__flags.push({ id: 730, post_id: o, by_user: 'u2', reason: 'not sure',
      created_at: new Date().toISOString(), closes_at: new Date(Date.now() + 2 * 3600e3).toISOString(),
      outcome: null, closed_at: null });
    self.__fvotes.push({ flag_id: 730, user_id: 'u2', agree: true });
    return load();
  }, other);
  await page.waitForTimeout(900);
  const Y = 640;
  const onFeedAt = async () => ({ feed: await page.evaluate(() => S.tab === 'feed' && !S.who && !S.open && !S.flag && !S.chat && !S.settings && !S.legal),
    y: await page.evaluate(() => scrollY), stack: await page.evaluate(() => backY.length) });
  const back = async (sel, label) => {
    await page.locator(sel).first().click();
    await page.waitForTimeout(500);
    const r = await onFeedAt();
    check(label, r.feed && r.y === Y && r.stack === 0, JSON.stringify(r));
  };
  const from = async () => { await page.evaluate(y => scrollTo(0, y), Y); await page.waitForTimeout(80); };

  await from(); await page.locator('.post .head .who').nth(1).click(); await page.waitForTimeout(500);
  await back('#app > .backx', 'a profile goes back to the feed where you were');

  await from(); await page.evaluate(() => openSettings()); await page.waitForTimeout(500);
  await back('#app .ghost.back', 'settings goes back to the feed where you were');

  await from(); await page.evaluate(() => openLegal('privacy')); await page.waitForTimeout(500);
  await back('#app .ghost.back', 'a document goes back to the feed where you were');

  await from(); await page.evaluate(() => openFlag(730)); await page.waitForTimeout(500);
  await back('#app .fbar .backx', 'a flag goes back to the feed where you were');

  await from(); await page.evaluate(() => openFlag('all')); await page.waitForTimeout(500);
  check('the flags list has a way back at the top', await page.locator('#app > .backx').count() === 1);
  await page.locator('.frow').first().click(); await page.waitForTimeout(500);
  await page.locator('#app .fbar .backx').click(); await page.waitForTimeout(500);
  check('  a flag opened from the list goes back to the list, not past it',
    await page.evaluate(() => S.flag) === 'all' && await page.locator('.frow').count() === 1,
    String(await page.evaluate(() => S.flag)));
  await back('#app > .backx', '  and the list goes back to the feed where you were');

  // Opened by calling in rather than by tapping the icon: the icon is in the feed's header,
  // and a click on it scrolls the page to the top to reach it — which is what a thumb has to
  // do as well, so "where you were" is the top in that case and proves nothing here. This is
  // about the stack under the hub, so the hub is opened with the page left where it is.
  await from(); await page.evaluate(() => openChats()); await page.waitForTimeout(500);
  check('the chat hub has a way back at the top', await page.locator('#app > .backx').count() === 1);
  await page.locator('.crow').first().click(); await page.waitForTimeout(500);
  check('  and a conversation has one at the top too', await page.locator('#app .cbar .backx').count() === 1);
  await page.locator('#app .cbar .backx').click(); await page.waitForTimeout(500);
  check('  a conversation goes back to the hub', await page.evaluate(() => S.chat) === 'list');
  await back('#app > .backx', '  and the hub goes back to the feed where you were');

  // A conversation reached from a group screen: back is still the hub, and back out of the
  // hub is the group, not the feed, at the spot you left it.
  await page.evaluate(() => go('groups')); await page.waitForTimeout(300);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(500);
  await page.evaluate(() => scrollTo(0, 220)); await page.waitForTimeout(80);
  await page.locator('#app .chatrow').click(); await page.waitForTimeout(500);
  await page.locator('#app .cbar .backx').click(); await page.waitForTimeout(500);
  check('a conversation opened from a group goes back to the hub first',
    await page.evaluate(() => S.chat) === 'list');
  await page.locator('#app > .backx').click(); await page.waitForTimeout(500);
  check('  and the hub goes back to the group, where you were',
    await page.evaluate(() => S.open === 1 && S.chat === null && scrollY === 220),
    JSON.stringify(await page.evaluate(() => ({ open: S.open, chat: S.chat, y: scrollY }))));

  // The two layers that are not screens: closing them changes nothing underneath.
  await page.evaluate(() => go('feed')); await page.waitForTimeout(300);
  await from(); await page.evaluate(() => openPost(S.posts[0].id)); await page.waitForTimeout(400);
  await page.locator('#one .backx').click(); await page.waitForTimeout(400);
  check('closing a post on its own leaves the feed where it was', (await onFeedAt()).y === Y);
  await page.evaluate(() => { S.stories = [{ id: 5, u: 'u2', kind: 'text', body: 'hi', style: {}, ts: Date.now() }]; render(); });
  await from(); await page.evaluate(() => openStory('u2')); await page.waitForTimeout(400);
  await page.locator('#story .who .x').click(); await page.waitForTimeout(400);
  check('closing a story leaves the feed where it was', (await onFeedAt()).y === Y);
});

// What is waiting, and what stops waiting once it has been read.
await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  await page.evaluate(() => {
    self.__msgs.push({ id: 950, group_id: 1, a: null, b: null, user_id: 'u2',
      body: 'anyone up', created_at: new Date().toISOString() });
    return load();
  });
  await page.waitForTimeout(900);
  check('something said by somebody else counts as waiting',
    await page.locator('.hdr .chatbtn i').count() === 1
    && (await page.locator('.hdr .chatbtn i').innerText()).trim() === '1',
    await page.locator('.hdr .chatbtn i').innerText());
  await page.locator('.hdr .chatbtn').click();
  await page.waitForTimeout(500);
  check('  and the row it is in says so', await page.locator('.crow.un').count() === 1);
  await page.locator('.crow').click();
  await page.waitForTimeout(900);
  check('  reading it stops it waiting',
    await page.evaluate(() => self.__reads.some(r => r.chat === 'g:1')),
    JSON.stringify(await page.evaluate(() => self.__reads)));
  await page.evaluate(() => { S.chat = null; S.chatFrom = null; go('feed'); });
  await page.waitForTimeout(600);
  check('    and the feed stops saying so too', await page.locator('.hdr .chatbtn i').count() === 0);

  // Your own words are never something waiting to be read.
  await page.evaluate(() => {
    self.__msgs.push({ id: 951, group_id: 1, a: null, b: null, user_id: 'u1',
      body: 'i am', created_at: new Date().toISOString() });
    return load();
  });
  await page.waitForTimeout(900);
  check('  and what you said yourself never counts as waiting',
    await page.locator('.hdr .chatbtn i').count() === 0);

  // A notification about one lands in it, not near it.
  await page.evaluate(() => { location.hash = '#chat-g:1'; });
  await page.waitForTimeout(700);
  check('  a notification about a message opens that conversation',
    await page.evaluate(() => S.chat) === 'g:1' && await page.locator('.csend [name=body]').count() === 1);
});

// A project where the v28 block has not been run.
await withPage({ ...NO_WHEEL, noChatTables: true }, async page => {
  await settle(page);
  check('without the chat block the app still loads', await page.isVisible('#bar')
    && await page.locator('.post').count() > 0);
  check('  with no error banner over it', await page.isHidden('#err'),
    await page.isHidden('#err') ? '' : await page.locator('#err span').innerText());
  check('  and no way in offered anywhere', await page.locator('.hdr .chatbtn').count() === 0);
});

// ---- what is happening while you are looking
//
// A push notification is for somebody who is not looking. This is the other half, and the
// two rules that matter are both about restraint: nothing for a post in your group, because
// the feed fills in underneath you, and nothing for the chat that is open in front of you.
const fire = (page, table, row, ev = 'INSERT') =>
  page.evaluate(([t, r, e]) => self.__live(t, { eventType: e, new: r }), [table, row, ev]);
const settleLive = p => p.waitForTimeout(1400);   // the burst window, plus the load it asks for

await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  check('the app subscribes to what it can show',
    (await page.evaluate(() => self.__liveTables())).includes('comments'));
  check('  and knows it is connected', await page.evaluate(() => liveOn) === true);

  // Somebody in your group posting: the feed fills in underneath you and says nothing.
  await page.evaluate(() => {
    self.__posts.push({ id: 510, group_id: 1, user_id: 'u2', metric: 'pushups', amount: 25,
      caption: '', video_path: 'live.mp4', day: new Date().toLocaleDateString('en-CA'),
      created_at: new Date().toISOString() });
  });
  const before = await page.locator('.post').count();
  await fire(page, 'posts', { id: 510, group_id: 1, user_id: 'u2' });
  await settleLive(page);
  check('a post in your group turns up in the feed on its own',
    await page.locator('.post').count() === before + 1,
    `${before} -> ${await page.locator('.post').count()}`);
  check('  and says nothing, because you can already see it',
    await page.isHidden('#drop'), await page.locator('#drop').innerText().catch(() => ''));

  // A comment on your own proof is news, and it lands on the comment.
  const mine = await page.evaluate(() => S.posts.find(p => p.userId === S.me.id).id);
  await page.evaluate(m => {
    self.__cmts.push({ id: 760, post_id: m, user_id: 'u2', body: 'how', created_at: new Date().toISOString() });
  }, mine);
  await fire(page, 'comments', { id: 760, post_id: mine, user_id: 'u2', body: 'how' });
  await settleLive(page);
  check('a comment on your own proof comes down from the top',
    await page.isVisible('#drop') && /Sam/.test(await page.locator('#drop').innerText())
    && /how/.test(await page.locator('#drop').innerText()),
    await page.locator('#drop').innerText());
  await page.locator('#drop .dropcard').click();
  await page.waitForTimeout(600);
  check('  and tapping it goes to that comment, not near it',
    await page.evaluate(() => !!document.querySelector('[data-cmt="760"]')));
  check('    taking the banner with it', await page.isHidden('#drop'));

  // Somebody else's proof being commented on is not your business.
  const theirs = await page.evaluate(() => S.posts.find(p => p.userId !== S.me.id).id);
  await page.evaluate(t => {
    self.__cmts.push({ id: 761, post_id: t, user_id: 'u2', body: 'nice', created_at: new Date().toISOString() });
  }, theirs);
  await fire(page, 'comments', { id: 761, post_id: theirs, user_id: 'u2', body: 'nice' });
  await settleLive(page);
  check('  a comment on somebody else’s proof says nothing to you',
    await page.isHidden('#drop'), await page.locator('#drop').innerText().catch(() => ''));

  // Nothing you did yourself is ever news to you.
  await page.evaluate(m => {
    self.__likes.push({ post_id: m, user_id: 'u1' });
  }, mine);
  await fire(page, 'likes', { post_id: mine, user_id: 'u1' });
  await settleLive(page);
  check('  and nothing you did yourself is news to you', await page.isHidden('#drop'));
});

// The chat you are reading, and the one you are not.
await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  await page.evaluate(() => openChat('g:1'));
  await page.waitForTimeout(700);
  check('the subscription takes the chat poll off its hands',
    await page.evaluate(() => chatPoll) === null);

  await page.evaluate(() => {
    self.__msgs.push({ id: 960, group_id: 1, a: null, b: null, user_id: 'u2',
      body: 'anyone up', created_at: new Date().toISOString() });
  });
  await fire(page, 'messages', { id: 960, group_id: 1, a: null, b: null, user_id: 'u2', body: 'anyone up' });
  await settleLive(page);
  check('  a line in the chat you are reading appears in it',
    /anyone up/.test(await page.locator('#app .msgs').innerText()),
    await page.locator('#app .msgs').innerText());
  check('    and says nothing, because you are reading it', await page.isHidden('#drop'));

  // The same line, in a conversation you are not looking at.
  await page.evaluate(() => { S.chat = null; S.chatFrom = null; render(); });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    self.__msgs.push({ id: 961, a: 'u1', b: 'u2', group_id: null, user_id: 'u2',
      body: 'see you tomorrow', created_at: new Date().toISOString() });
  });
  await fire(page, 'messages', { id: 961, a: 'u1', b: 'u2', group_id: null, user_id: 'u2', body: 'see you tomorrow' });
  await settleLive(page);
  check('  a line in one you are not looking at does come down from the top',
    await page.isVisible('#drop') && /see you tomorrow/.test(await page.locator('#drop').innerText()),
    await page.locator('#drop').innerText());
  await page.locator('#drop .dropcard').click();
  await page.waitForTimeout(800);
  check('    and tapping it opens that conversation',
    await page.evaluate(() => S.chat) === 'u:u2');
});

// Saying yes, and the end of a flag: both are things that happen to you without you doing
// anything, which is exactly what the banner is for.
await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  await fire(page, 'friendships', { a: 'u1', b: 'u2' });
  await settleLive(page);
  check('somebody accepting your request says so',
    await page.isVisible('#drop') && /accepted/i.test(await page.locator('#drop').innerText()),
    await page.locator('#drop').innerText());
  await page.locator('#drop .x').click();
  await page.waitForTimeout(300);
  check('  and it can be sent away', await page.isHidden('#drop'));

  // A banner goes on its own, or it is a thing to be cleared rather than a thing to be read.
  await fire(page, 'invites', { id: 55, type: 'friend', from_user: 'u3', to_user: 'u1' });
  await settleLive(page);
  check('  a request coming in says so too', await page.isVisible('#drop'));
  await page.waitForTimeout(5200);
  check('    and goes away on its own', await page.isHidden('#drop'));
});

// A project that has not turned realtime on in the dashboard. Nothing here is allowed to
// be a thing the app needs in order to work.
await withPage({ ...NO_WHEEL, noRealtime: true }, async page => {
  await settle(page);
  check('without realtime the app comes up exactly as it did', await page.isVisible('#bar')
    && await page.locator('.post').count() > 0);
  check('  with no error banner over it', await page.isHidden('#err'),
    await page.isHidden('#err') ? '' : await page.locator('#err span').innerText());
  await page.evaluate(() => openChat('g:1'));
  await page.waitForTimeout(600);
  check('  and the chat falls back to asking for itself',
    await page.evaluate(() => chatPoll) !== null);
});

// ---- a picture for a group
//
// The same bucket, the same crop and the same 512px square a person's picture is. What is
// different is where it is filed — a group is not a user, and the avatars policies key on
// the first folder being your own id — so the path is what this is really about.
await withPage({ ...NO_WHEEL, friends: true }, async page => {
  await settle(page);
  await page.evaluate(() => go('groups'));
  await page.waitForTimeout(400);
  check('a group with no picture wears its first letter',
    (await page.locator('.ghead .av.gav').first().innerText()).trim() === 'M',
    await page.locator('.ghead .av.gav').first().innerText());

  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(500);
  await page.evaluate(() => groupDlg(S.groups.find(x => x.id === 1)));
  await page.waitForTimeout(400);
  // Behind More, for a group that has no picture yet.
  await page.locator('#dlg details.gmore summary').click();
  check('  editing it offers somewhere to put one',
    await page.locator('#dlg #avprev .av').count() === 1
    && /camera/i.test(await page.locator('#dlg').innerText()));
  check('    and says who may change it',
    /anyone in it can change it/i.test(await page.locator('#dlg').innerText()));

  // Straight through the crop, the way the camera and the file picker both arrive at it.
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 8;
    const g = c.getContext('2d'); g.fillStyle = '#123456'; g.fillRect(0, 0, 8, 8);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    await openCrop(new File([blob], 'pic.png', { type: 'image/png' }), 'file');
  });
  await page.waitForTimeout(500);
  check('  a picture chosen for it goes through the same crop a face does',
    await page.locator('#crop').evaluate(d => d.open) === true);
  await page.evaluate(() => useCrop());
  await page.waitForTimeout(600);
  check('    and lands in the form as the picture it will be',
    await page.locator('#dlg #avprev .av img').count() === 1);

  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(1200);
  const up = await page.evaluate(() => (self.__uploads || []).at(-1));
  check('  saving files it under the group, not under whoever saved it',
    up && up.bucket === 'avatars' && /^g\/1\/\d+\.jpg$/.test(up.path) && up.type === 'image/jpeg',
    JSON.stringify(up));
  const wrote = await page.evaluate(() => self.__edits.filter(e => e.table === 'groups' && 'avatar_path' in e).at(-1));
  check('    and writes that path onto the group',
    wrote && wrote.avatar_path === up.path, JSON.stringify(wrote));

  // And once it is really saved — read back through a load, not set on S by hand — it is
  // the group's face everywhere the letter used to be.
  await page.evaluate(() => go('groups'));
  await page.waitForTimeout(800);
  check('  the group wears it in the list',
    (await page.locator('.ghead .av.gav img').first().getAttribute('src') || '').includes(up.path),
    await page.locator('.ghead .av.gav img').first().getAttribute('src').catch(() => 'no img'));
  await page.evaluate(() => openChat('g:1'));
  await page.waitForTimeout(700);
  check('    and at the top of its chat',
    (await page.locator('.cbar .av.gav img').getAttribute('src') || '').includes(up.path));
  await page.evaluate(() => closeChat());
  await page.waitForTimeout(600);
  await page.evaluate(() => openChats());
  await page.waitForTimeout(600);
  check('    and in the list of chats',
    (await page.locator('.crow .av.gav img').first().getAttribute('src') || '').includes(up.path));
});

// A picture that will not upload must not take the name and the quotas down with it.
await withPage({ ...NO_WHEEL, uploadFails: true }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(400);
  await page.evaluate(() => groupDlg(S.groups.find(x => x.id === 1)));
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Evenings');
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 8;
    c.getContext('2d').fillRect(0, 0, 8, 8);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    await openCrop(new File([blob], 'pic.png', { type: 'image/png' }), 'file');
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => useCrop());
  await page.waitForTimeout(400);
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(1400);
  const named = await page.evaluate(() => self.__edits.filter(e => e.table === 'groups' && e.name).at(-1));
  check('a picture that will not upload still saves the rest of the group',
    named && named.name === 'Evenings', JSON.stringify(named));
  check('  and says so rather than failing quietly',
    await page.isVisible('#err') && /picture/i.test(await page.locator('#err span').innerText()),
    await page.locator('#err span').innerText().catch(() => ''));
});

// Which groups you are willing to have on show.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { go('profile'); });
  await page.waitForTimeout(500);
  check('a profile shows no groups until you pick some', await page.locator('.gchips').count() === 0);
  await page.evaluate(() => { S.profiles.u1.shown_groups = [S.groups[0].id]; render(); });
  await page.waitForTimeout(250);
  check('  one picked shows as a chip', await page.locator('.gchip').count() === 1
    && /Mornings/.test(await page.locator('.gchip').innerText()));
  check('    carrying your run in that group', /day streak/.test(await page.locator('.gchip').innerText()),
    await page.locator('.gchip').innerText());
  await page.evaluate(() => { S.profiles.u1.shown_groups = [9999]; render(); });
  await page.waitForTimeout(250);
  check('  a group you are not in is never shown, whatever the list says',
    await page.locator('.gchip').count() === 0);
  await page.evaluate(() => { openSettings(); });
  await page.waitForTimeout(400);
  await page.locator('.li:has-text("Profile groups")').click();
  await page.waitForTimeout(350);
  check('  and settings is where you choose', await page.locator('#dlg input[name=g]').count() === 1);
});

// A long run leaves a mark. Earned once, kept whatever happens next, and never a second
// time for the same number.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('a name with no long run behind it carries no badge',
    await page.locator('.post .head .bchip').count() === 0);

  // A hundred days, all of them behind us: the history is what earns it. The confetti has
  // its own tests; here it is marked as already seen so it does not sit over the badges.
  const claimed = await page.evaluate(async () => {
    try { localStorage.milestone = '1000'; } catch (e) {}
    const g = S.groups[0], d = n => { const x = new Date(); x.setDate(x.getDate() - n); return x.toLocaleDateString('en-CA'); };
    for (let i = 0; i < 120; i++) S.totals.push({g: g.id, u: 'u1', d: d(i), m: 'pushups', n: 50});
    // A run can only be as old as the group it is in, so the group is made old enough to hold it.
    S.groups.forEach(x => { x.created_at = new Date(Date.now() - 130 * 864e5).toISOString(); }); S.joined = {};
    S.badges = []; self.__badges = [];
    await claimBadges();
    return {have: badgesOf('u1').map(b => b.n), sent: self.__badges.map(b => b.streak)};
  });
  check('  a run of 120 days earns every milestone it passed', claimed.have.join() === '10,25,50,100',
    JSON.stringify(claimed));
  check('    and each one is written down, not worked out again later',
    claimed.sent.slice().sort((a, b) => a - b).join() === '10,25,50,100', JSON.stringify(claimed.sent));
  check('    stopping at the ones that are big enough to mean something',
    !claimed.have.some(n => n < 10));

  // Run it again: the badges are already there, so nothing new is claimed.
  const again = await page.evaluate(async () => { await claimBadges(); return self.__badges.length; });
  check('  asking again claims nothing', again === 4, String(again));

  // The run breaks. The badge is not a reading of the current state.
  const broken = await page.evaluate(() => {
    S.totals = S.totals.filter(t => !(t.u === 'u1' && t.m === 'pushups'));
    render();
    return {streak: Math.max(0, ...myGroups().map(g => streak(g, 'u1'))), badges: badgesOf('u1').map(b => b.n)};
  });
  check('  and a broken run keeps every badge it earned', broken.streak === 0 && broken.badges.join() === '10,25,50,100',
    JSON.stringify(broken));

  // Next to a name, only the highest of them.
  await page.evaluate(() => { S.badges = [{u: 'u2', n: 25, ts: Date.now()}, {u: 'u2', n: 365, ts: Date.now()}]; render(); });
  await page.waitForTimeout(250);
  const chips = await page.locator('.post .head .bchip').count();
  check('somebody who has earned several wears the highest one beside their name', chips >= 1);
  check('  one badge, not a row of them', await page.evaluate(() =>
    [...document.querySelectorAll('.post[data-post] .head')].every(h => h.querySelectorAll('.bchip').length <= 1)));
  check('    and it is the highest', await page.evaluate(() => topBadge('u2').n) === 365);
  // No ground of its own, on the post's gray card, in either theme: it used to wear the white
  // every other button on a card is given.
  const clear = () => page.evaluate(() => [...document.querySelectorAll('.bchip')].map(b => getComputedStyle(b).backgroundColor));
  const light = await clear();
  await page.evaluate(() => { setTheme('dark'); render(); }); await page.waitForTimeout(200);
  const dark = await clear();
  await page.evaluate(() => { setTheme('light'); render(); }); await page.waitForTimeout(200);
  check('  with no background of its own on the post, light or dark', light.length > 0 && dark.length > 0
    && [...light, ...dark].every(c => c === 'rgba(0, 0, 0, 0)'), JSON.stringify({light, dark}));

  await page.locator('.post .head .bchip').first().click();
  await page.waitForTimeout(350);
  const win = await page.locator('#dlg .bwin').innerText();
  check('  tapping it says what the milestone is', /365/.test(win) && /day streak/i.test(win)
    && /full year/i.test(win), win);
  check('    and whose it is', /Sam/.test(win), win);
  { const t = await page.evaluate(() => $('#dlg').getBoundingClientRect().top);
    await page.mouse.click(20, Math.max(4, t / 2)); }
  await page.waitForTimeout(300);
  check('    and it closes', await page.locator('#dlg').isHidden());

  // All of them on the profile, in the order they were earned.
  await page.evaluate(() => { S.badges = [{u: 'u1', n: 25, ts: Date.now()}, {u: 'u1', n: 10, ts: Date.now()}, {u: 'u1', n: 100, ts: Date.now()}, {u: 'u1', n: 1000, ts: Date.now()}]; go('profile'); });
  await page.waitForTimeout(350);
  check('your profile shows every badge you have', await page.locator('.bshelf button').count() === 4);
  check('  lowest first', await page.locator('.bshelf button').first().innerText() === '10',
    await page.locator('.bshelf button').first().innerText());
  check('  each one drawn differently', await page.evaluate(() => {
    const arts = [...document.querySelectorAll('.bshelf .bdg')].map(el => el.innerHTML);
    return new Set(arts).size === arts.length;
  }));
  // Your own open the Badges screen, where every one of them says what it is (v218).
  check('  and openable from there too', await page.evaluate(() =>
    document.querySelector('.bshelf button').getAttribute('onclick').includes("openSub('badges')")));
  const grounds = async () => page.evaluate(() => [...document.querySelectorAll('.bshelf button, .pf .bchip')].map(b => getComputedStyle(b).backgroundColor));
  const pl = await grounds();
  await page.evaluate(() => { setTheme('dark'); render(); }); await page.waitForTimeout(200);
  const pd = await grounds();
  await page.evaluate(() => { setTheme('light'); render(); }); await page.waitForTimeout(200);
  check('  none of them with a background of its own on the profile either, light or dark', pl.length >= 4 && pd.length >= 4
    && [...pl, ...pd].every(c => c === 'rgba(0, 0, 0, 0)'), JSON.stringify({pl, pd}));
  check('  every one of them has a name and a line', await page.evaluate(() =>
    MILESTONES.every(n => BADGE_NAME[n] && MILESTONE_LINE[n])));
  check('  and 10 is drawn as the lowest: a dot, where 25 has a chevron', await page.evaluate(() =>
    /<circle/.test(badgeMark(10)) && !/<circle/.test(badgeMark(25)) && badgeMark(10) !== badgeMark(25)));

  // go() loads again, so the badges claimed above go from the stand-in database as well.
  await page.evaluate(() => { S.badges = []; self.__badges = []; go('profile'); });
  await page.waitForTimeout(300);
  check('  and with none yet, it says where they start', /Badges start at a 10 day streak/.test(await page.locator('#app').innerText()));
});

// 10 came after the others. A project that has not run v62 refuses a 10; the rest still go
// in, and the 10 is not left on the profile as if it had, until the SQL is there.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    try { localStorage.milestone = '1000'; } catch (e) {}
    const g = S.groups[0], d = n => { const x = new Date(); x.setDate(x.getDate() - n); return x.toLocaleDateString('en-CA'); };
    for (let i = 0; i < 30; i++) S.totals.push({g: g.id, u: 'u1', d: d(i), m: 'pushups', n: 50});
    S.groups.forEach(x => { x.created_at = new Date(Date.now() - 40 * 864e5).toISOString(); }); S.joined = {};
    self.__badgesBefore62 = true; S.badges = []; self.__badges = [];
    await claimBadges();
    const before = {have: badgesOf('u1').map(b => b.n), sent: self.__badges.map(b => b.streak)};
    self.__badgesBefore62 = false;
    await claimBadges();
    return {before, after: {have: badgesOf('u1').map(b => b.n), sent: self.__badges.map(b => b.streak).sort((a, b) => a - b)}};
  });
  check('before v62, the 25 is still written down', r.before.sent.join() === '25', JSON.stringify(r));
  check('  and the refused 10 is not shown', r.before.have.join() === '25', JSON.stringify(r));
  check('  and once the SQL is run, the next look claims it', r.after.have.join() === '10,25' && r.after.sent.join() === '10,25',
    JSON.stringify(r));
});

// A story is findable from the face on a post, not only from the row at the top: somebody
// scrolling the feed should not have to go back up to notice one.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const ring = () => page.locator('.post .head .rg.new').first();
  // Every face is a button now, because one with no story behind it opens the profile.
  // What a ring means is the lit or quiet state, not the presence of the button.
  check('a face on a post carries no ring when there is no story behind it',
    await page.locator('.post .head .rg.new, .post .head .rg.old').count() === 0
    && await page.locator('.post .head .av').count() > 0);

  await page.evaluate(() => {
    S.stories = [{id: 40, u: 'u2', kind: 'text', body: 'out early', ts: Date.now() - 36e5, style: {}}];
    S.seen = []; render();
  });
  await page.waitForTimeout(250);
  check('  a story lights the ring on every post of theirs', await page.locator('.post .head .rg.new').count() >= 1);
  check('    and leaves your own face unlit', await page.evaluate(() => {
    const mine = [...document.querySelectorAll('.post[data-post]')].filter(el => /@ari/.test(el.querySelector('.head').innerText));
    return mine.length > 0 && mine.every(el => !el.querySelector('.head .rg.new, .head .rg.old'));
  }));
  await ring().click();
  await page.waitForTimeout(300);
  check('  tapping it opens their story', await page.locator('#story').isVisible()
    && /out early/i.test(await page.locator('#story .face').innerText()));
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(350);
  check('  and once watched the ring goes quiet, on the post as well as the row',
    await page.locator('.post .head .rg.old').count() >= 1
    && await page.locator('.post .head .rg.new').count() === 0
    && await page.locator('.stories .s:not(.me):not(.quota) .rg.old').count() === 1);
  check('    with the face still there', await page.locator('.post .head .rg .av').count() >= 1);
  // A day old and it is nobody's ring any more.
  await page.evaluate(() => { S.stories = S.stories.map(x => ({...x, ts: Date.now() - 25 * 36e5})); render(); });
  await page.waitForTimeout(250);
  check('  a story that has expired takes its ring with it',
    await page.locator('.post .head .rg.new, .post .head .rg.old').count() === 0);
});

// Every sheet has a way back out of it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => storyKind());
  await page.waitForTimeout(300);
  check('the new-story sheet offers a way out', /cancel/i.test(await page.locator('#dlg').innerText()),
    await page.locator('#dlg').innerText());
  await page.locator('#dlg button:has-text("Cancel")').click();
  await page.waitForTimeout(350);
  check('  and taking it leaves nothing behind', await page.locator('#dlg').isHidden()
    && await page.evaluate(() => S.draft) === null
    && await page.locator('#make').isHidden());

  // The dark part of the screen is the other way out.
  const above = async () => { const t = await page.evaluate(() => $('#dlg').getBoundingClientRect().top);
    await page.mouse.click(20, Math.max(4, t / 2)); await page.waitForTimeout(350); };
  await page.evaluate(() => storyKind());
  await page.waitForTimeout(300);
  await above();
  check('  tapping beside it closes it too', await page.locator('#dlg').isHidden());

  // On a sheet with a form in it as well: changing your mind is the commoner case than a
  // stray tap, and every sheet on a phone works this way.
  await page.evaluate(() => groupDlg());
  await page.waitForTimeout(400);
  check('    a sheet with a form in it', await page.locator('#dlg form').count() === 1);
  await above();
  check('      goes the same way', await page.locator('#dlg').isHidden());
});

// What happened today, and only today. Yesterday is not news by the morning.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  // Noon rather than "an hour ago": a test that runs just after midnight would otherwise
  // be asking whether an hour ago was yesterday, and sometimes it is.
  await page.evaluate(() => {
    const noon = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - n); return d.getTime(); };
    S.comments = [{id: 901, postId: S.posts[0].id, userId: 'u2', body: 'strong', ts: noon(0)},
                  {id: 902, postId: S.posts[0].id, userId: 'u2', body: 'yesterday', ts: noon(1)}];
    S.posts = S.posts.map(p => ({...p, ts: noon(4)}));            // only the comments are news
    render();
  });
  await page.waitForTimeout(200);
  const box = page.locator('.act');
  check('the activity line is about today', /today/i.test(await box.locator('summary').innerText()),
    await box.locator('summary').innerText());
  check('  and leaves yesterday out of it', await page.locator('.act .e').count() === 1, await box.innerText());
  check('    counting only what it lists', /\b1\b/.test(await box.locator('summary').innerText()),
    await box.locator('summary').innerText());
  await page.evaluate(() => {
    const noon = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - n); return d.getTime(); };
    S.comments = S.comments.map(c => ({...c, ts: noon(2)})); render();
  });
  await page.waitForTimeout(200);
  check('  with nothing today, there is no line at all', await page.locator('.act').count() === 0);
});

// Stories. Only people with one running are in the row, unseen first, and somebody you
// share a group with who has posted nothing is simply not in it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const put = rows => page.evaluate(list => {
    S.stories = list.map(r => ({...r, ts: Date.now() - (r.agoMins || 1) * 60000, style: r.style || {}}));
    S.seen = []; render();
  }, rows);

  await put([]);
  check('with nobody posting, the row is just your own circle',
    await page.locator('.stories .s:not(.quota)').count() === 1);
  check('  which offers to add one', /Add story/.test(await page.locator('.stories .s.me').innerText()));

  // A day is not one story. Having posted one must not be the thing that stops the next.
  await put([{id: 50, u: 'u1', kind: 'text', body: 'first of the day'}]);
  check('  your own circle keeps offering another once you have posted one',
    await page.locator('.stories .s.me .plus').count() === 1);
  await page.locator('.stories .s.me .plus').click();
  await page.waitForFunction(() => $('#cam').open && CAM.step === 'ready', null, {timeout: 8000}).catch(() => {});
  check('    and it opens the story camera, rather than the one you have',
    await page.evaluate(() => $('#cam').open && CAM.for === 'story') && await page.locator('#story').isHidden());
  await page.locator('#cammodes button[data-m=text]').click();
  await page.waitForTimeout(300);
  check('    on a blank card, not the one already up',
    await page.locator('#make').isVisible() && await page.evaluate(() => S.draft.body) === ''
    && await page.evaluate(() => S.draft.editing) === undefined);
  await page.evaluate(() => closeDraft());
  await page.locator('.stories .s.me .own').click();
  await page.waitForTimeout(300);
  check('    while the ring itself still watches back what is there',
    await page.locator('#story').isVisible() && /first of the day/i.test(await page.locator('#story .face').innerText()));
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(250);
  await put([]);
  check('    and somebody you share a group with but who has posted nothing is not in it',
    await page.locator('.stories .s:not(.quota)').count() === 1);

  await put([{id: 1, u: 'u2', kind: 'text', body: 'day one'}]);
  check('somebody with a story appears', await page.locator('.stories .s:not(.quota)').count() === 2);
  check('  with a lit ring because it has not been watched',
    await page.locator('.stories .s:not(.me):not(.quota) .rg.new').count() === 1);

  // Watched, and the ring goes quiet rather than the person disappearing.
  await page.locator('.stories .s:not(.me):not(.quota)').click();
  await page.waitForTimeout(300);
  check('  tapping it opens the story', await page.locator('#story').isVisible());
  // The Strong face sets them in capitals, which is a look, not a change to the words.
  check('    with the words on it', /day one/i.test(await page.locator('#story .face').innerText()),
    await page.locator('#story .face').innerText());
  check('    and it counts as seen', await page.evaluate(() => S.seen.length) === 1);
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(250);
  check('    the ring is quiet once watched',
    await page.locator('.stories .s:not(.me):not(.quota) .rg.old').count() === 1);
  check('      and they are still in the row', await page.locator('.stories .s:not(.quota)').count() === 2);

  // Unseen ones come first however they arrive.
  await page.evaluate(() => {
    S.profiles.u3 = {id: 'u3', username: 'kit', display_name: 'Kit'};
    S.groups[0].members = [...new Set([...S.groups[0].members, 'u3'])];
  });
  await put([{id: 1, u: 'u2', kind: 'text', body: 'seen one'}, {id: 2, u: 'u3', kind: 'text', body: 'fresh'}]);
  await page.evaluate(() => { S.seen = [1]; render(); });
  await page.waitForTimeout(150);
  check('the unseen one is pulled to the front',
    /Kit/.test(await page.locator('.stories .s:not(.me):not(.quota)').first().innerText()),
    await page.locator('.stories .s:not(.me):not(.quota)').first().innerText());
  check('  and it is the lit one', await page.evaluate(() =>
    document.querySelectorAll('.stories .s:not(.me):not(.quota)')[0].querySelector('.rg').classList.contains('new')));

  // Swiping, which is one line through everybody rather than one person at a time. The
  // line is the row: yours, then anyone unseen, then everyone already caught up with —
  // and being able to swipe back to one you have watched is the point of it.
  await page.evaluate(() => {
    S.profiles.u3 = {id: 'u3', username: 'kit', display_name: 'Kit'};
    S.groups[0].members = [...new Set([...S.groups[0].members, 'u3'])];
  });
  await put([
    {id: 101, u: 'u1', kind: 'text', body: 'mine one'}, {id: 102, u: 'u1', kind: 'text', body: 'mine two'},
    {id: 201, u: 'u2', kind: 'text', body: 'theirs one'}, {id: 202, u: 'u2', kind: 'text', body: 'theirs two'},
    {id: 301, u: 'u3', kind: 'text', body: 'kit only'},
  ]);
  await page.evaluate(() => { S.seen = [201, 202]; render(); });
  await page.waitForTimeout(150);
  check('the line is yours, then unseen, then already watched',
    (await page.evaluate(() => storyPeople())).join(' ') === 'u1 u3 u2',
    (await page.evaluate(() => storyPeople())).join(' '));
  check('  and somebody already watched is still in it, to be swiped back to',
    (await page.evaluate(() => storyPeople())).includes('u2'));

  // A real drag, not a call to stepStory: the tap zones cover the whole face, so this is
  // also the check that a swipe does not step twice by leaving a click behind it.
  const swipe = async dir => {
    await page.mouse.move(dir < 0 ? 300 : 90, 400);
    await page.mouse.down();
    await page.mouse.move(dir < 0 ? 90 : 300, 402, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(420);        // it slides the rest of the way now, then redraws
  };
  const where = () => page.evaluate(() => S.story && {uid: S.story.uid, i: S.story.i, p: S.story.p});

  await page.evaluate(() => openStory('u1'));
  await page.waitForTimeout(200);
  check('opening your own starts at the front of the line', JSON.stringify(await where()) === '{"uid":"u1","i":0,"p":0}',
    JSON.stringify(await where()));
  // Sideways leaves this person. You have two of your own up and a swipe goes past both,
  // because that is what a sideways drag means in a story viewer: the rest of somebody's
  // is not something you drag through one at a time — that is what tapping is for.
  await swipe(-1);
  check('  a swipe across leaves this person, whatever else they posted',
    JSON.stringify(await where()) === '{"uid":"u3","i":0,"p":1}', JSON.stringify(await where()));
  check('    showing theirs, not yours', /kit only/i.test(await page.locator('#story .face').innerText()));
  await swipe(-1);
  check('  and on again into somebody whose stories were all watched',
    JSON.stringify(await where()) === '{"uid":"u2","i":0,"p":2}', JSON.stringify(await where()));
  await swipe(1);
  check('  swiping back reaches the person before',
    JSON.stringify(await where()) === '{"uid":"u3","i":0,"p":1}', JSON.stringify(await where()));
  await swipe(1);
  check('    and back again lands on the last of yours',
    JSON.stringify(await where()) === '{"uid":"u1","i":1,"p":0}', JSON.stringify(await where()));
  await swipe(1);
  check('  at the front of the line there is nothing before it, and it stays open',
    await page.locator('#story').isVisible()
    && JSON.stringify(await where()) === '{"uid":"u1","i":1,"p":0}', JSON.stringify(await where()));
  // Tapping is the thing that walks within a person, so it is what gets back to the front.
  await page.locator('#story .tap.back').first().click();
  await page.waitForTimeout(200);
  check('    which a tap backwards walks into',
    JSON.stringify(await where()) === '{"uid":"u1","i":0,"p":0}', JSON.stringify(await where()));

  // Another of the same person's arrives with nothing in between: no second pane, no
  // slide, no wait. Two of somebody's own stories are not two people, and sliding between
  // them said they were.
  await page.locator('#story .tap.fwd').first().click();
  await page.waitForTimeout(50);
  const within = await page.evaluate(() => ({
    panes: document.querySelectorAll('#strack .pane').length,
    armed: document.querySelector('#strack').dataset.armed || null,
    dx: getComputedStyle(document.querySelector('#strack')).getPropertyValue('--dx').trim(),
    at: S.story && { uid: S.story.uid, i: S.story.i },
  }));
  check('  another of the same person’s arrives at once, with nothing sliding',
    within.panes === 1 && !within.armed && JSON.stringify(within.at) === '{"uid":"u1","i":1}',
    JSON.stringify(within));

  // Crossing to somebody else is the one that moves, because that really is a journey.
  await page.locator('#story .tap.fwd').first().click();
  await page.waitForTimeout(60);
  const across = await page.evaluate(() => ({
    panes: document.querySelectorAll('#strack .pane').length,
    armed: document.querySelector('#strack').dataset.armed,
    dx: getComputedStyle(document.querySelector('#strack')).getPropertyValue('--dx').trim(),
    i: S.story.i, uid: S.story.uid,
  }));
  check('    but leaving them for the next person builds the pair and moves them',
    across.panes === 2 && across.armed === '1' && /^-\d+px$/.test(across.dx), JSON.stringify(across));
  check('      without having arrived yet', across.uid === 'u1', JSON.stringify(across));
  await page.evaluate(() => stepStory(1));   // a second tap mid-slide must not double-step
  await page.waitForTimeout(450);
  check('      and it arrives once, however many taps landed on the way',
    JSON.stringify(await where()) === '{"uid":"u3","i":0,"p":1}'
    && await page.evaluate(() => document.querySelectorAll('#strack .pane').length) === 1,
    JSON.stringify(await where()));

  // Motion turned off goes straight to the far side even across people.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#story .tap.back').first().click();
  await page.waitForTimeout(60);
  check('  with motion turned off even that lands at once',
    JSON.stringify(await where()) === '{"uid":"u1","i":1,"p":0}'
    && await page.evaluate(() => document.querySelectorAll('#strack .pane').length) === 1,
    JSON.stringify(await where()));
  await page.emulateMedia({ reducedMotion: null });

  // The bar is what moves when nothing else does, so it has to really run.
  const bar = await page.evaluate(() => {
    const b = document.querySelector('#story .bars i.now b');
    return b && { run: getComputedStyle(b).animationName, dur: b.style.getPropertyValue('--run') };
  });
  check('  and the bar on the one being watched fills as it runs',
    bar && bar.run === 'barfill' && /^\d+ms$/.test(bar.dur), JSON.stringify(bar));

  // Press and hold and it waits for you, which is the reason a card of text is not a race.
  await page.mouse.move(195, 400);
  await page.mouse.down();
  await page.waitForTimeout(320);
  const heldNow = await page.evaluate(() => ({ cls: $('#story').classList.contains('held'),
    play: getComputedStyle(document.querySelector('#story .bars i.now b')).animationPlayState }));
  check('  holding it stops the clock and the bar with it',
    heldNow.cls && heldNow.play === 'paused', JSON.stringify(heldNow));
  const wasAt = await where();
  await page.mouse.up();
  await page.waitForTimeout(250);
  check('    letting go starts it again, and the hold was not also a tap',
    JSON.stringify(await where()) === JSON.stringify(wasAt)
    && await page.evaluate(() => !$('#story').classList.contains('held')),
    `${JSON.stringify(wasAt)} -> ${JSON.stringify(await where())}`);

  // Off the end of the line is the way out, which is what it always was off the end of
  // one person's.
  await swipe(-1); await swipe(-1); await swipe(-1); await swipe(-1);
  check('  off the end of the line it closes',
    await page.locator('#story').isHidden() && await page.evaluate(() => S.story) === null);

  // Opened part way along, the line is still the whole line in both directions. Watching
  // all of that moved everybody into the seen half, so the line is put back the way it was
  // first: this is about where you come in, not about what the order does as you go.
  await page.evaluate(() => { S.seen = [201, 202]; render(); });
  await page.waitForTimeout(150);
  await page.evaluate(() => openStory('u2'));
  await page.waitForTimeout(200);
  check('opening somebody already watched starts on their first',
    JSON.stringify(await where()) === '{"uid":"u2","i":0,"p":2}', JSON.stringify(await where()));
  await swipe(1);
  check('  and swiping back from them reaches the person before',
    JSON.stringify(await where()) === '{"uid":"u3","i":0,"p":1}', JSON.stringify(await where()));

  // Pulled down, it comes away as a card you are holding: smaller, with what is behind
  // showing through, and the clock stopped while it is in your hand.
  await page.mouse.move(195, 300);
  await page.mouse.down();
  await page.mouse.move(197, 360, { steps: 6 });
  await page.waitForTimeout(80);
  const pulled = await page.evaluate(() => ({ pull: $('#story').classList.contains('pull'), held: $('#story').classList.contains('held'),
    sc: +getComputedStyle($('#story')).getPropertyValue('--sc'), fade: +getComputedStyle($('#story')).getPropertyValue('--fade') }));
  check('pulling a story down shrinks it, shows what is behind, and holds the clock',
    pulled.pull && pulled.held && pulled.sc < 1 && pulled.fade < 1, JSON.stringify(pulled));
  // Not far enough, and it springs back and carries on, on the same story.
  await page.mouse.move(197, 330, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  check('  let go short and it springs back to the same story, running again',
    JSON.stringify(await where()) === '{"uid":"u3","i":0,"p":1}'
    && await page.evaluate(() => !$('#story').classList.contains('pull') && !$('#story').classList.contains('held')
      && !$('#story').getAttribute('style')), JSON.stringify(await where()));
  // Far enough and it is gone, without the drag also counting as a tap on the way.
  await page.mouse.move(195, 250);
  await page.mouse.down();
  await page.mouse.move(200, 450, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(450);
  check('  pull it far enough and it closes',
    await page.locator('#story').isHidden() && await page.evaluate(() => S.story) === null);
  // Up the screen is not a way out.
  await page.evaluate(() => openStory('u3'));
  await page.waitForTimeout(350);
  await page.mouse.move(195, 500);
  await page.mouse.down();
  await page.mouse.move(195, 300, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  check('  while pushing it up does nothing', await page.locator('#story').isVisible());
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(250);

  // A day old is gone, and the policy says the same thing on the server.
  await put([{id: 9, u: 'u2', kind: 'text', body: 'yesterday', agoMins: 60 * 25}]);
  check('a story older than a day is not in the row', await page.locator('.stories .s:not(.quota)').count() === 1);

  // Who watched yours is yours to know. The eye sits on your own story and on nobody else's.
  await put([{id: 20, u: 'u1', kind: 'text', body: 'mine'}, {id: 21, u: 'u2', kind: 'text', body: 'theirs'}]);
  await page.evaluate(() => { S.views = [{s: 20, u: 'u2', ts: Date.now() - 60000}, {s: 20, u: 'u3', ts: Date.now()}, {s: 21, u: 'u3', ts: Date.now()}]; render(); });
  await page.evaluate(() => openStory('u1'));
  await page.waitForTimeout(200);
  check('your own story counts who watched it', await page.locator('#story .eye').innerText() === '2',
    await page.locator('#story .eye').innerText());
  await page.locator('#story .eye').click();
  await page.waitForTimeout(150);
  const sheet = await page.locator('#story .seenby').innerText();
  check('  and tapping the count names them', /2 views/.test(sheet) && /Kit/.test(sheet), sheet);
  check('    newest first', sheet.indexOf('Kit') < sheet.indexOf('Sam'), sheet);
  check('    without counting you', !/@ari/.test(sheet));
  await page.locator('#story .seenby .x').click();
  await page.waitForTimeout(150);
  check('    and it closes', await page.locator('#story .seenby').isHidden());
  await page.locator('#story .who .x').click();
  await page.evaluate(() => openStory('u2'));
  await page.waitForTimeout(200);
  check("somebody else's story has no such count", await page.locator('#story .eye').count() === 0);

  // Answering one: a heart, and as many emoji as you like, drifting up the side.
  check('  it can be liked instead', await page.locator('#story .answer .lk').count() === 1);
  check('    starting empty', !await page.locator('#story .answer .lk').evaluate(b => b.classList.contains('on')));
  await page.locator('#story .answer .lk').click();
  await page.waitForTimeout(250);
  check('    tapping it goes red at once', await page.locator('#story .answer .lk').evaluate(b => b.classList.contains('on')));
  check('      with the like really sent', (await page.evaluate(() => self.__slikes)).length === 1,
    JSON.stringify(await page.evaluate(() => self.__slikes)));
  check('      and the story is still open', await page.locator('#story').isVisible());
  await page.locator('#story .answer .lk').click();
  await page.waitForTimeout(250);
  check('    and again takes it back', !await page.locator('#story .answer .lk').evaluate(b => b.classList.contains('on'))
    && (await page.evaluate(() => self.__slikes)).length === 0);

  await page.locator('#story .answer .rx').click();
  await page.waitForTimeout(200);
  check('  and reacted to', await page.locator('#story .reactpick button').count() >= 5);
  await page.locator('#story .reactpick button').first().click();
  await page.waitForTimeout(300);
  check('    the reaction floats up the side of it', await page.locator('#story .reacts span').count() === 1);
  check('      and was really sent', (await page.evaluate(() => self.__sreacts)).length === 1);
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(250);

  // Your own story says what it got, and offers no heart to press on yourself.
  await page.evaluate(() => { S.slikes = [{s: 20, u: 'u2'}, {s: 20, u: 'u3'}]; S.sreacts = [{s: 20, u: 'u2', e: '\ud83d\udd25'}]; openStory('u1'); });
  await page.waitForTimeout(300);
  check('your own story counts the hearts it got', /2/.test(await page.locator('#story .tally').innerText()));
  check('  shows what people left on it', await page.locator('#story .reacts span').count() === 1);
  check('  and offers nothing to press on yourself', await page.locator('#story .answer').count() === 0);

  // Who watched and who liked are the same sheet read two ways.
  await page.locator('#story .tally').click();
  await page.waitForTimeout(200);
  const liked = await page.locator('#story .seenby').innerText();
  check('  tapping the count says who liked it', /2 likes/.test(liked) && /Sam/.test(liked) && /Kit/.test(liked), liked);
  check('    marking what each of them left', await page.locator('#story .seenby .hrt').count() === 2
    && await page.locator('#story .seenby .em').count() === 1);
  // The sheet covers the buttons that opened it, so it carries both lists itself.
  await page.locator('#story .seenby .tabs button').first().click();
  await page.waitForTimeout(200);
  check('    and the other list is one tap away, inside the sheet',
    await page.locator('#story .seenby .tabs button.on').innerText().then(t => /views?$/.test(t.trim())));

  // A story of your own opens a menu, not a bin, and nothing in the app is an emoji you press.
  check('your own story has no bin on it', !/[\u{1F300}-\u{1FAFF}]/u.test(
    await page.locator('#story .who .bin').innerText() || 'x'));
  await page.locator('#story .who .bin').click();
  await page.waitForTimeout(300);
  const menu = await page.locator('#dlg .menu').innerText();
  check('  it offers more than deleting', /edit/i.test(menu) && /likes/i.test(menu) && /viewers/i.test(menu), menu);
  check('    with deleting last', /delete/i.test((await page.locator('#dlg .menu button').last().innerText())));
  await page.locator('#dlg .menu button').first().click();
  await page.waitForTimeout(350);
  check('  editing reopens the editor on that story', await page.locator('#make').isVisible()
    && await page.evaluate(() => S.draft.editing) === 20);
  check('    saving rather than sharing', /save/i.test(await page.locator('#make .go').innerText()),
    await page.locator('#make .go').innerText());
  await page.evaluate(() => { S.draft.body = 'reworded'; });
  await page.locator('#make .go').click();
  await page.waitForTimeout(400);
  const edits = (await page.evaluate(() => self.__edits)).filter(e => e.table === 'stories');
  check('    and it goes back to the story it came from, not up as a new one',
    edits.length === 1 && edits[0].body === 'reworded'
    && await page.evaluate(() => S.stories.filter(x => x.body === 'reworded').length) === 0,
    JSON.stringify(edits));
});

// Making one. The words are typed onto the card itself and every control changes the
// thing rather than a preview of it; the two it writes for you arrive as drafts.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => newStory());
  await page.waitForTimeout(250);
  check('the editor opens on a blank card', await page.locator('#make').isVisible());
  const type = page.locator('#make .type');
  check('  with the words typed straight onto the card',
    await type.count() === 1 && await type.evaluate(el => el.isContentEditable));
  check('    inside it, not in a box somewhere else', await page.evaluate(() => {
    const a = document.querySelector('#make .type').getBoundingClientRect(), b = document.querySelector('#make .face').getBoundingClientRect();
    return a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  }));

  await type.click();
  await page.keyboard.type('fifty done');
  await page.waitForTimeout(200);
  check('  what is typed is held as the story', await page.evaluate(() => S.draft.body) === 'fifty done',
    await page.evaluate(() => S.draft.body));

  const look = () => page.evaluate(() => {
    const w = document.querySelector('#make .type');
    return {bg: document.querySelector('#make .face').style.background, font: w.style.fontFamily, ink: w.style.color, cls: w.className, x: w.style.left, sh: w.style.textShadow};
  });
  const before = await look();
  // Every choice is laid out at once in a tray, the one in use marked; nothing to cycle.
  await page.locator('#make .bgbtn').click();
  await page.waitForTimeout(200);
  check('  the background button opens every background at once', await page.locator('#make .tray[data-tray=bg] .tile').count() >= 16
    && await page.locator('#make .tray .tile.on').count() === 1);
  await page.locator('#make .tray .tile').nth(3).click();
  await page.waitForTimeout(200);
  check('    and picking one changes the card', (await look()).bg !== before.bg && await page.locator('#make .tray[data-tray=bg]').count() === 1);
  const pill = await page.locator('#make .fontpill').innerText();
  await page.locator('#make .fontpill').click();
  await page.waitForTimeout(200);
  check('  the font pill opens every face at once', await page.locator('#make .tray[data-tray=font] .fonts button').count() >= 8
    && await page.locator('#make .tray .fonts button.on').count() === 1);
  check('    with size and alignment in the same tray', await page.locator('#make .tray .chip').count() === 6);
  await page.locator('#make .tray .fonts button').nth(6).click();
  await page.waitForTimeout(200);
  check('    and picking one changes the words', (await look()).font !== before.font
    && await page.locator('#make .fontpill').innerText() !== pill);
  await page.locator('#make .tray .chip[aria-label="Align left"]').click();
  await page.waitForTimeout(150);
  check('    alignment too', await page.evaluate(() => styleOf(S.draft).align) === 'left');
  await page.locator('#make .inkbtn').click();
  await page.waitForTimeout(200);
  check('  the colour sits next to the font, and opens every colour at once',
    await page.locator('#make .tray[data-tray=ink] .dot').count() >= 16);
  await page.locator('#make .tray .dot').nth(3).click();
  await page.waitForTimeout(200);
  check('    and picking one recolours the words', (await look()).ink !== before.ink);
  check('    and the card carries the same colour, so the decoration follows it',
    await page.evaluate(() => document.querySelector('#make .face').style.color !== ''));
  await page.locator('#make .tb[aria-label="Text effect"]').click();
  await page.waitForTimeout(200);
  check('  the words can wear an effect', await page.locator('#make .tray[data-tray=fx] .fxs button').count() === 6);
  await page.locator('#make .tray .fxs button').nth(5).click();
  await page.waitForTimeout(200);
  check('    a glow is a glow', /px/.test((await look()).sh) && await page.evaluate(() => styleOf(S.draft).box) === 5, (await look()).sh);
  await page.locator('#make .tray .fxs button').nth(4).click();
  await page.waitForTimeout(200);
  check('    and an outline is hollow', await page.evaluate(() => /text-stroke/.test(document.querySelector('#make .type').getAttribute('style'))));
  await page.locator('#make .tray .fxs button').nth(0).click();
  await page.waitForTimeout(150);

  // Dragged, and remembered where it was let go.
  const box = await type.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 120, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  check('  the words can be dragged down the card', await page.evaluate(() => styleOf(S.draft).y) > .55,
    String(await page.evaluate(() => styleOf(S.draft).y)));

  // As many stickers as you like; a tap takes one off again.
  await page.locator('#make .tb[aria-label=Sticker]').click();
  await page.waitForTimeout(150);
  check('  the sticker tray has plenty to choose from', await page.locator('#make .tray .stks button').count() >= 50);
  await page.locator('#make .tray .stks button').first().click();
  await page.waitForTimeout(200);
  check('  a sticker lands on the card', await page.locator('#make .face .stk').count() === 1
    && await page.locator('#make .tray').count() === 0);
  await page.locator('#make .tb[aria-label=Sticker]').click();
  await page.waitForTimeout(150);
  await page.locator('#make .tray .stks button').nth(3).click();
  await page.waitForTimeout(200);
  check('    and a second one joins it rather than replacing it', await page.locator('#make .face .stk').count() === 2
    && await page.evaluate(() => styleOf(S.draft).stks.length) === 2);
  await page.locator('#make .face .stk').first().click();
  await page.waitForTimeout(200);
  check('    tapping one takes it off', await page.locator('#make .face .stk').count() === 1);
  check('  a story from before, with its one sticker, still draws it',
    await page.evaluate(() => (storyFace({kind: 'text', body: 'x', style: {stk: '🔥', sx: .5, sy: .7}}).match(/class="stk"/g) || []).length === 1));

  await page.evaluate(() => closeDraft());
  await page.waitForTimeout(150);
  check('  and closing it throws the draft away', await page.evaluate(() => S.draft) === null);
});

// An icon drawn at nothing by nothing is an icon nobody can press. This is the check that
// was missing when the emoji on two buttons was swapped for a drawing: the swap was tested
// for the absence of the emoji and not for the presence of anything in its place, so both
// buttons went invisible and stayed that way for three versions.
const drawn = async (page, sel) => page.evaluate(s => {
  const el = document.querySelector(s);
  if (!el) return 'missing';
  const svg = el.tagName === 'svg' ? el : el.querySelector('svg');
  if (!svg) return 'no svg';
  const r = svg.getBoundingClientRect();
  return r.width >= 12 && r.height >= 12 ? 'ok' : `${Math.round(r.width)}x${Math.round(r.height)}`;
}, sel);

await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('the menu on your own post is drawn, not nothing', await drawn(page, '.post .head .more') === 'ok',
    await drawn(page, '.post .head .more'));
  check('  and so is the emoji button on a reply box', await drawn(page, '.post .cin .emo') === 'ok',
    await drawn(page, '.post .cin .emo'));
  check('  and the heart on a reply', await page.evaluate(() => {
    S.comments = [{id: 880, postId: S.posts[0].id, userId: 'u2', body: 'x', ts: Date.now()}]; render(); return true;
  }) && await drawn(page, '.c .clk') === 'ok', await drawn(page, '.c .clk'));

  // Every icon on a button, across the screens, at a size a thumb can find.
  const tiny = await page.evaluate(() => {
    const bad = [];
    for (const b of document.querySelectorAll('button')) {
      if (!b.offsetParent && b.offsetWidth === 0) continue;         // not on screen
      for (const svg of b.querySelectorAll('svg')) {
        const r = svg.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) bad.push(`${b.className || b.getAttribute('aria-label') || '?'} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return bad;
  });
  check('no button on the feed carries an icon too small to see', tiny.length === 0, tiny.join(' | '));
});

// The three dots on your own story: under the ✕, and only on your own.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => {
    S.stories = [{id: 70, u: 'u1', kind: 'text', body: 'mine', ts: Date.now() - 36e5, style: {}},
                 {id: 71, u: 'u2', kind: 'text', body: 'theirs', ts: Date.now() - 18e5, style: {}}];
    S.seen = []; render(); openStory('u1');
  });
  await page.waitForTimeout(400);
  check('your own story carries three dots', await page.locator('#story .who .bin').count() === 1);
  check('  drawn at a size worth pressing', await drawn(page, '#story .who .bin') === 'ok',
    await drawn(page, '#story .who .bin'));
  const place = await page.evaluate(() => {
    const d = document.querySelector('#story .who .bin').getBoundingClientRect();
    const x = document.querySelector('#story .who .x').getBoundingClientRect();
    return {below: d.top >= x.bottom - 2, aligned: Math.abs((innerWidth - d.right) - (innerWidth - x.right)) <= 8};
  });
  check('    under the ✕, not beside it', place.below, JSON.stringify(place));
  check('    and lined up with it', place.aligned, JSON.stringify(place));
  await page.locator('#story .who .bin').click();
  await page.waitForTimeout(400);
  const menu = await page.locator('#dlg .menu').innerText();
  check('  and it opens the menu', /edit/i.test(menu) && /delete/i.test(menu), menu);
  await page.evaluate(() => dlg());
  await page.locator('#story .who .x').click();
  await page.waitForTimeout(300);

  await page.evaluate(() => openStory('u2'));
  await page.waitForTimeout(400);
  // Somebody else's story has dots too, since the stores want everything reportable, but
  // they open Report and Block rather than anything that edits or deletes it.
  await page.locator('#story .who .bin').click(); await page.waitForTimeout(200);
  const theirs = await page.locator('#dlg .menu').innerText();
  check("somebody else's story offers Report, not Edit or Delete", /report/i.test(theirs) && !/edit|delete/i.test(theirs), theirs);
  await page.evaluate(() => dlg()); await page.waitForTimeout(250);
  check('  but still has the way out', await page.locator('#story .who .x').count() === 1);
});

// An emoji is something people leave on each other's things, never a control.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  await page.evaluate(() => newStory());
  await page.waitForTimeout(250);
  check('the sticker button is drawn, not an emoji',
    !emoji.test(await page.locator('#make .tb[aria-label=Sticker]').innerText())
    && await page.locator('#make .tb[aria-label=Sticker] svg').count() === 1,
    await page.locator('#make .tb[aria-label=Sticker]').innerText());
  check('  and what it opens is all emoji, which is the point of it',
    await page.evaluate(() => { draftTray('stk'); return true; }));
  await page.evaluate(() => closeDraft());
  await page.waitForTimeout(200);
  check('the emoji button on a comment box is drawn too',
    !emoji.test(await page.locator('.post .cin .emo').first().innerText())
    && await page.locator('.post .cin .emo svg').count() >= 1,
    await page.locator('.post .cin .emo').first().innerText());
});

// A day done with your challenge is still the day — one card, not two — worded with the
// challenge the way a post is: "100 cold shower pushups", not "100 pushups" with a second
// card about the cold shower.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const chal = await page.evaluate(() => {
    const g = S.groups[0], w = S.wheels[0];
    const sp = {id: 91, wheel_id: w.id, user_id: 'u1', cycle: cycleOf(w), sat_out: false, days_required: 1,
      results: [{seq: 0, kind: 'challenge', label: 'Your challenge', value: 'Cold shower'}]};
    S.spins = [...S.spins.filter(x => x.user_id !== 'u1'), sp];
    S.totals = [...S.totals, {g: g.id, u: 'u1', d: today(), m: 'pushups', n: 50, sp: sp.id, ch: 'Cold shower'}];
    return {done: [...doneChallengeIds()], text: effChallenge(sp)};
  });
  check('a challenge is finished when its days are in', chal.done.includes(91) && chal.text === 'Cold shower',
    JSON.stringify(chal));
  await page.evaluate(() => suggestAfterPost(S.groups[0]));
  await page.waitForTimeout(300);
  const total = await page.evaluate(() => done(S.groups[0], me().id, 'pushups'));
  check('  and offers the day\'s card for it', await page.locator('#make').isVisible()
    && (await page.locator('#make .canvas > .face .t .tbig').innerText()).trim() === String(total),
    await page.locator('#make .canvas > .face').innerText());
  check('    worded with the challenge, the way a post says it',
    /of 50 cold shower pushups/i.test(await page.locator('#make .canvas > .face .t .tsub').innerText()),
    await page.locator('#make .canvas > .face .t .tsub').innerText());
  check('    one card, not a second one about the challenge',
    !/challenge done/i.test(await page.locator('#make .canvas > .face .t').innerText()));
  check('    wearing one of the looks, which can be swapped', await page.evaluate(() => {
    if (!tplOf(styleOf(S.draft).tpl)) return false;
    draftTpl('medal'); return styleOf(S.draft).tpl === 'medal';
  }) && /cold shower pushups/i.test(await page.locator('#make .canvas > .face .t-medal').innerText()));
  check('    it is a draft, not a post', await page.evaluate(() => S.stories.length) === 0);
  await page.evaluate(() => closeDraft());

  // The challenge only names the day when it carried the day: posts done with it have to
  // meet the quota on their own, the same rule the wheel counts challenge days by. Twenty
  // cold-shower pushups on a fifty-pushup day is a plain day with some cold showers in it.
  await page.evaluate(() => {
    S.totals = S.totals.map(t => t.sp === 91 ? {...t, n: 20} : t);
    suggestAfterPost(S.groups[0]);
  });
  await page.waitForTimeout(300);
  const plain = await page.locator('#make .canvas > .face .t .tsub').innerText();
  check('  a day the challenge did not carry is just the day',
    /of 50 pushups/i.test(plain) && !/cold shower/i.test(plain), plain);
  await page.evaluate(() => closeDraft());
});

// The one it writes for you. Built, never sent on its own.
//
// The number on it is the DAY's, which is the whole point of the card and was wrong for a
// while: it used to be handed the amount off the post that happened to finish the day, so
// a day of 50 then 12 announced itself as 12. The day is loaded here as two totals that
// add to something neither of them is, so a card showing either one fails.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const dayTotal = await page.evaluate(() => {
    const g = S.groups[0];
    S.totals = [...S.totals, { g: g.id, u: me().id, m: 'pushups', d: today(), n: 12 }];
    suggestAfterPost(g);
    return done(g, me().id, 'pushups');
  });
  await page.waitForTimeout(250);
  check('finishing the day offers a story already written', await page.locator('#make').isVisible());
  check('  the day adds up to more than any one post of it', dayTotal === 62, String(dayTotal));
  const big = (await page.locator('#make .canvas > .face .t .tbig').innerText()).trim();
  check('  and the number drawn large is the day, not the post that closed it', big === '62', big);
  check('    with the day\'s goal under it', /of 50 pushups/i.test(await page.locator('#make .canvas > .face .t .tsub').innerText()));
  check('  it wears one of the looks it can write', await page.evaluate(() => !!tplOf(styleOf(S.draft).tpl)));
  check('  it is a draft, not a post', await page.evaluate(() => S.stories.length) === 0);
  check('  which can still be edited before it goes', await page.locator('#make .canvas > .face .type').count() === 1);

  // Whichever look the hash chose, the tray can swap it, and the day survives the swap.
  await page.evaluate(() => draftTpl('medal'));
  await page.waitForTimeout(200);
  check('  a different look can be chosen for it', await page.evaluate(() => styleOf(S.draft).tpl) === 'medal'
    && (await page.locator('#make .canvas > .face .t-medal .tbig').innerText()).trim() === '62');
  await page.evaluate(() => closeDraft());

  // Two quotas cannot both be a number the size of the card, so they become a list.
  await page.evaluate(() => {
    const g = S.groups[0];
    g.quotas = [{ metric: 'pushups', target: 50 }, { metric: 'situps', target: 20 }];
    S.totals = [...S.totals, { g: g.id, u: me().id, m: 'situps', d: today(), n: 24 }];
    suggestAfterPost(g);
  });
  await page.waitForTimeout(250);
  check('a group with two quotas gets both of them, as a list',
    await page.locator('#make .canvas > .face .t .tstack .tsrow').count() === 2
    && /50/.test(await page.locator('#make .canvas > .face .t .tstack').innerText())
    && /situps/i.test(await page.locator('#make .canvas > .face .t .tstack').innerText()),
    await page.locator('#make .canvas > .face .t').innerText());
  check('  and no single number pretending to be the day',
    await page.locator('#make .canvas > .face .t .tbig').count() === 0);
  await page.evaluate(() => closeDraft());

  // A milestone is reached by finishing a day, so sharing it shares that day: the same
  // card, not a second one with only the streak on it. Pressed through the celebration's
  // own button, since that is the only way in.
  await page.evaluate(() => party(25));
  await page.waitForTimeout(250);
  await page.locator('#party button.share').click();
  await page.waitForTimeout(300);
  check('sharing a streak milestone offers the day\'s card', await page.locator('#make').isVisible()
    && await page.evaluate(() => Array.isArray(styleOf(S.draft).rows) && styleOf(S.draft).rows.length > 0),
    await page.locator('#make .canvas > .face').innerText());
  check('  wearing a look, like every card it writes',
    await page.evaluate(() => !!tplOf(styleOf(S.draft).tpl)));
  await page.evaluate(() => closeDraft());
});

// ---- picking a look for the card it writes: a button with its name on it, and a row of the
// real story in each look, your numbers and words included, drawn by the story's own code.
for (const W of [390, 360]) await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: W, height: W === 360 ? 740 : 844 });
  await settle(page);
  await page.evaluate(() => { const g = S.groups[0]; S.totals = [...S.totals, { g: g.id, u: me().id, m: 'pushups', d: today(), n: 12 }];
    suggestAfterPost(g); draftTpl('medal'); });
  await page.waitForTimeout(300);
  const LOOKS = ['Stamp', 'Wax', 'Medal', 'Confetti', 'Fireworks', 'Comic', 'Stickers'];
  const bar = () => page.evaluate(() => { const r = s => { const b = document.querySelector(s).getBoundingClientRect(); return {l: b.left, r: b.right}; };
    const lb = document.querySelector('#make .lookbtn'), go = document.querySelector('#make .go');
    return {who: r('#make .who'), look: r('#make .lookbtn'), go: r('#make .go'), vw: innerWidth,
      lookWhole: lb.scrollWidth <= lb.clientWidth + 1, goWhole: go.scrollWidth <= go.clientWidth + 1}; });
  const b = await bar();
  check(`${W}px: the look has its own button on the bottom bar, between the name and Share`, b.who.r <= b.look.l && b.look.r <= b.go.l && b.go.r <= b.vw
    && b.lookWhole && b.goWhole, JSON.stringify(b));
  check(`${W}px:   saying which look it is, with a picture of it`, await page.evaluate(() => {
    const lb = document.querySelector('#make .lookbtn');
    return lb.getAttribute('aria-label') === 'Change look, now Medal' && /Look\s*Medal/i.test(lb.innerText)
      && !!lb.querySelector('.lkthumb .face.tpl .t-medal') && !lb.querySelector('[contenteditable]');
  }));
  check(`${W}px:   and the four-squares button is gone from the top`, await page.locator('#make [aria-label="Change the look"]').count() === 0);
  const closed = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('#make .lookbtn'));
    return {bg: c.backgroundColor, fg: c.color, chev: getComputedStyle(document.querySelector('#make .lookbtn .chev')).transform}; });
  check(`${W}px:   closed it is one of the editor's buttons, the chevron pointing up`, closed.bg === 'rgba(255, 255, 255, 0.16)' && closed.fg === 'rgb(255, 255, 255)'
    && closed.chev === 'none', JSON.stringify(closed));

  await page.locator('#make .lookbtn').click();
  await page.waitForTimeout(350);
  const open = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('#make .lookbtn'));
    return {bg: c.backgroundColor, fg: c.color, chev: getComputedStyle(document.querySelector('#make .lookbtn .chev')).transform}; });
  check(`${W}px: tapped, it opens the looks and lights up, the chevron pointing down`, open.bg === 'rgb(255, 255, 255)' && open.fg === 'rgb(11, 12, 14)'
    && /matrix\(-1/.test(open.chev) && await page.locator('#make .tray[data-tray=tpl]').count() === 1, JSON.stringify(open));
  check(`${W}px:   headed "Pick a look", with all seven to swipe through`, /Pick a look/.test(await page.locator('#make .lkhead').innerText())
    && /Swipe for all 7/.test(await page.locator('#make .lkhead').innerText())
    && (await page.locator('#make .looks .lk').evaluateAll(xs => xs.map(x => x.getAttribute('aria-label')))).join() === LOOKS.map(n => `${n} look`).join());
  const tiles = await page.evaluate(() => [...document.querySelectorAll('#make .looks .lk')].map(b => {
    const f = b.querySelector('.lkp .face'), r = b.querySelector('.lkf').getBoundingClientRect(), fr = f.getBoundingClientRect();
    return {tag: b.tagName, w: Math.round(r.width), h: Math.round(r.height), hidden: b.querySelector('.lkp').getAttribute('aria-hidden'),
      edit: !!b.querySelector('[contenteditable]'), pe: getComputedStyle(b.querySelector('.lkp .face')).pointerEvents,
      cover: fr.width >= r.width - 1 && fr.height >= r.height - 1, tpl: [...f.querySelector('.t').classList].find(c => /^t-/.test(c)), big: (f.querySelector('.tbig') || {}).textContent,
      words: (f.querySelector('.type') || {}).textContent};
  }));
  check(`${W}px:   each a story-shaped tile of the real story in that look, with your number and your words`, tiles.length === 7
    && tiles.every((t, i) => t.tag === 'BUTTON' && t.w === 88 && t.h === 156 && t.cover && t.big === '62' && t.words === 'Mornings'
      && t.tpl === `t-${['stamp', 'wax', 'medal', 'confetti', 'fireworks', 'comic', 'sticker'][i]}`), JSON.stringify(tiles));
  check(`${W}px:   pictures only: nothing in them can be edited, pressed or read out`, tiles.every(t => !t.edit && t.pe === 'none' && t.hidden === 'true'));
  check(`${W}px:   drawn by the story's own code, the same as the card would be`, await page.evaluate(() => {
    const t = [...document.querySelectorAll('#make .looks .lk')][3].querySelector('.lkp').innerHTML, ref = document.createElement('span');
    ref.innerHTML = storyFace({...S.draft, style: {...styleOf(S.draft), tpl: 'confetti', bg: tplOf('confetti').bg, ink: tplOf('confetti').ink}}, false, false);
    return t === ref.innerHTML;
  }));
  const on = () => page.evaluate(() => ({on: [...document.querySelectorAll('#make .lk.on')].map(b => b.getAttribute('aria-label')),
    checks: document.querySelectorAll('#make .lk .lkon').length, ring: getComputedStyle(document.querySelector('#make .lk.on .lkf')).boxShadow,
    name: getComputedStyle(document.querySelector('#make .lk.on .lkn')).color}));
  const o1 = await on();
  check(`${W}px:   the one you are on ringed, ticked and named in white`, o1.on.join() === 'Medal look' && o1.checks === 1
    && /rgb\(5, 7, 6\) 0px 0px 0px 2.5px.*rgb\(255, 255, 255\) 0px 0px 0px 5px/.test(o1.ring) && o1.name === 'rgb(255, 255, 255)', JSON.stringify(o1));
  check(`${W}px:   and scrolled into view the first time it opens`, await page.evaluate(() => {
    const row = document.querySelector('#make .looks'), t = row.querySelector('.lk.on'), r = row.getBoundingClientRect(), x = t.getBoundingClientRect();
    return x.left >= r.left && x.right <= r.right;
  }));
  // Flip through them: the card changes each time, the row stays open and stays where it was.
  for (const [name, id] of [['Comic', 'comic'], ['Stickers', 'sticker'], ['Wax', 'wax'], ['Fireworks', 'fireworks']]) {
    const tile = page.locator(`#make .lk[aria-label="${name} look"]`);
    await tile.scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => document.querySelector('#make .looks').scrollLeft);
    await tile.click();
    await page.waitForTimeout(200);
    const st = await page.evaluate(() => ({tpl: styleOf(S.draft).tpl, open: !!document.querySelector('#make .tray[data-tray=tpl]'),
      sl: document.querySelector('#make .looks').scrollLeft, card: !!document.querySelector('#make .canvas > .face .t'), on: document.querySelector('#make .lk.on').getAttribute('aria-label'),
      label: document.querySelector('#make .lookbtn').getAttribute('aria-label')}));
    const card = await page.evaluate(id => !!document.querySelector(`#make .canvas > .face .t-${id}`), id);
    check(`${W}px:   ${name}: the card changes, the row stays open where it was, the tick moves`, st.tpl === id && card && st.open
      && Math.abs(st.sl - before) < 2 && st.on === `${name} look` && st.label === `Change look, now ${name}`, JSON.stringify({before, st}));
  }
  // A tap on the card, away from the words, puts it away.
  const cf = await page.locator('#make .canvas > .face').boundingBox();
  await page.mouse.click(cf.x + 20, cf.y + 20);
  await page.waitForTimeout(250);
  check(`${W}px: a tap on the card closes the looks`, await page.locator('#make .tray').count() === 0
    && await page.evaluate(() => getComputedStyle(document.querySelector('#make .lookbtn .chev')).transform) === 'none');
  await page.evaluate(() => closeDraft());
});

// The previews are the story, whatever the story holds: a list of quotas, a challenge, and
// whatever was chosen after the look. And Share posts what the editor shows.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => suggest({rows: [{d: 62, t: 50, m: 'pushups', c: null}, {d: 24, t: 20, m: 'situps', c: null}], st: 9, seed: 'x', body: 'Day 9 · Mornings'}));
  await page.waitForTimeout(250);
  await page.evaluate(() => draftTray('tpl')); await page.waitForTimeout(250);
  check('with two quotas every preview is the list, both numbers in it', await page.evaluate(() =>
    [...document.querySelectorAll('#make .looks .lkp .face')].every(f => f.querySelectorAll('.tsrow').length === 2 && /situps/.test(f.textContent) && /24/.test(f.textContent))));
  await page.evaluate(() => closeDraft());
  await page.evaluate(() => suggest({rows: [{d: 62, t: 50, m: 'pushups', c: 'Cold shower'}], st: 9, seed: 'y', body: 'Day 9 · Mornings'}));
  await page.waitForTimeout(250);
  await page.evaluate(() => draftTray('tpl')); await page.waitForTimeout(250);
  check('  and with a challenge, every preview names it, with the day\'s number', await page.evaluate(() =>
    [...document.querySelectorAll('#make .looks .lkp .face')].every(f => /cold shower/i.test(f.textContent) && /62/.test(f.textContent))));
  // A look, then a font, a colour and a sticker, then the looks again.
  await page.locator('#make .lk[aria-label="Wax look"]').click(); await page.waitForTimeout(150);
  await page.evaluate(() => { draftTray('font'); }); await page.waitForTimeout(150);
  await page.locator('#make .tray .fonts button').nth(5).click(); await page.waitForTimeout(150);
  await page.evaluate(() => { draftTray('ink'); }); await page.waitForTimeout(150);
  await page.locator('#make .tray .dot').nth(4).click(); await page.waitForTimeout(150);
  await page.evaluate(() => { draftSticker('🔥'); }); await page.waitForTimeout(150);
  await page.locator('#make .lookbtn').click(); await page.waitForTimeout(300);
  const after = await page.evaluate(() => {
    const main = document.querySelector('#make .canvas > .face'), wax = document.querySelector('#make .lk[aria-label="Wax look"] .lkp .face');
    const mt = main.querySelector('.type'), wt = wax.querySelector('.type');
    const thumb = document.querySelector('#make .lookbtn .lkthumb .face .type');
    // A tile is the story as it would be if that look were picked now, which brings the look's
    // own ink with it (draftTpl); the button's picture is the card exactly as it is.
    return {font: mt.style.fontFamily === wt.style.fontFamily, lookInk: wt.style.color !== mt.style.color && styleOf(S.draft).ink !== tplOf('wax').ink,
      thumb: thumb.style.color === mt.style.color && thumb.style.fontFamily === mt.style.fontFamily, stk: wax.querySelectorAll('.stk').length, mainStk: main.querySelectorAll('.stk').length};
  });
  check('after a font, a colour and a sticker the looks open again, showing the font and the sticker', after.font && after.stk === 1 && after.mainStk === 1, JSON.stringify(after));
  check('  each tile with that look\'s own colours, as picking it would give, and the button\'s picture the card as it is', after.lookInk && after.thumb, JSON.stringify(after));
  // Put away, the way the other trays are, before reaching what was under it.
  await page.locator('#make .lookbtn').click(); await page.waitForTimeout(250);
  check('  and the Look button closes them again', await page.locator('#make .tray').count() === 0);
  // The sticker on the card still drags, and only that one: the ones in the previews are pictures.
  const stk = await page.locator('#make .canvas > .face .stk').boundingBox();
  const was = await page.evaluate(() => JSON.stringify(styleOf(S.draft).stks));
  await page.mouse.move(stk.x + stk.width / 2, stk.y + stk.height / 2); await page.mouse.down();
  await page.mouse.move(stk.x + stk.width / 2 + 40, stk.y + stk.height / 2 + 60, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(200);
  check('  the sticker on the card still drags', await page.evaluate(w => JSON.stringify(styleOf(S.draft).stks) !== w && styleOf(S.draft).stks.length === 1, was));
  // And so do the words, and a tap on them still puts the caret in them.
  const ty = await page.locator('#make .canvas > .face .type').boundingBox();
  const wasXY = await page.evaluate(() => [styleOf(S.draft).x, styleOf(S.draft).y].join());
  await page.mouse.move(ty.x + ty.width / 2, ty.y + ty.height / 2); await page.mouse.down();
  await page.mouse.move(ty.x + ty.width / 2 - 30, ty.y + ty.height / 2 - 80, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(200);
  check('  so do the words', await page.evaluate(w => [styleOf(S.draft).x, styleOf(S.draft).y].join() !== w, wasXY));
  const ty2 = await page.locator('#make .canvas > .face .type').boundingBox();
  await page.mouse.click(ty2.x + ty2.width / 2, ty2.y + ty2.height / 2); await page.waitForTimeout(150);
  check('    and a tap on them is a caret in them', await page.evaluate(() => document.activeElement === document.querySelector('#make .canvas > .face .type')));
  // Share: what goes up is what the editor shows.
  const style = await page.evaluate(() => JSON.stringify(styleOf(S.draft)));
  await page.evaluate(() => { document.activeElement && document.activeElement.blur(); });
  await page.locator('#make .go').click();
  await page.waitForTimeout(500);
  const up = await page.evaluate(() => self.__stories.at(-1));
  check('Share posts exactly the card the editor showed', !!up && JSON.stringify(up.style) === style && up.body === 'Day 9 · Mornings' && up.kind === 'text',
    JSON.stringify({style, up: up && up.style}));
});

// The line under the figure: one line when it fits, wrapped within the card when it does not.
// On a look only; words on any other story are sized as they always were.
await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const line = body => page.evaluate(async body => {
    suggest({rows: [{d: 10, t: 10, m: 'pushups', c: null}], st: 10, seed: 's', body}); await new Promise(r => setTimeout(r, 200));
    const t = document.querySelector('#make .canvas > .face .type'), f = t.closest('.face'), lh = parseFloat(getComputedStyle(t).lineHeight);
    const pad = parseFloat(getComputedStyle(t).paddingTop) + parseFloat(getComputedStyle(t).paddingBottom);
    const out = {lines: Math.round((t.getBoundingClientRect().height - pad) / lh), w: t.getBoundingClientRect().width / f.getBoundingClientRect().width};
    closeDraft(); return out;
  }, body);
  const short = await line('Day 10 · Push-up crew');
  check('on a look, "Day 10 · Push-up crew" stays on one line', short.lines === 1, JSON.stringify(short));
  const long = await line('Day 10 · The early morning push-up crew from the office downstairs');
  check('  and a line too long for the card wraps within 88% of it', long.lines >= 2 && long.w <= .885, JSON.stringify(long));
  // A plain story: no Look button, and its words as wide as they always were.
  const plain = await page.evaluate(async () => {
    newStory({kind: 'text', body: 'Day 10 · Push-up crew'}); await new Promise(r => setTimeout(r, 200));
    const t = document.querySelector('#make .canvas > .face .type');
    const out = {look: !!document.querySelector('#make .lookbtn'), tpl: t.closest('.face').classList.contains('tpl'), tray: document.querySelectorAll('#make .looks').length};
    closeDraft(); return out;
  });
  check('a plain text story has no Look button, and is not a look, so the one-line rule never reaches its words', !plain.look && !plain.tpl && plain.tray === 0, JSON.stringify(plain));
  const media = await page.evaluate(async () => {
    const out = [];
    for (const kind of ['photo', 'video']) { newStory({kind, file: new File([new Uint8Array(10)], kind === 'photo' ? 'p.jpg' : 'v.mp4', {type: kind === 'photo' ? 'image/jpeg' : 'video/mp4'}), body: ''});
      await new Promise(r => setTimeout(r, 150)); out.push(!!document.querySelector('#make .lookbtn')); closeDraft(); }
    return out;
  });
  check('  nor does a photo or a video story', media.join() === 'false,false', JSON.stringify(media));
});

// A tap handler that throws used to throw into nothing: the rejection catcher only sees
// promises, and a plain error event went nowhere. That is a tap that does nothing, with
// nothing to copy and send.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => {
    const b = document.createElement('button'); b.id = 'boom';
    b.style.cssText = 'position:fixed;top:0;left:0;z-index:99';   // clear of the docked tab bar
    b.setAttribute('onclick', "throw new Error('tap went wrong')");
    document.body.append(b);
  });
  await page.locator('#boom').click();
  await page.waitForTimeout(200);
  check('an error thrown by a tap shows on the bar, in plain words', /something's off/i.test(await page.innerText('#err'))
    && !/tap went wrong/.test(await page.innerText('#err')), await page.innerText('#err'));
});

// ---- who liked it
await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  await page.evaluate(() => {
    const id = S.posts[0].id, ts = Date.now() + 1000;
    localStorage['likesSeen:u1'] = 1;
    S.likes = [{p: id, u: 'u2', ts}]; S.reacts = [{p: id, u: 'u2', e: '🔥', ts}]; render();
  });
  check('a post says who liked it', /Liked by Sam/i.test(await page.locator('.post .lkby').first().innerText()));
  await page.locator('.post .acts .lk').first().click();
  check('  your own heart opens the list', /Likes and reactions[\s\S]*Sam[\s\S]*🔥/i.test(await page.innerText('#dlg'))
    && (await page.evaluate(() => self.__likes)).length === 0);
  await page.evaluate(() => dlg()); await page.waitForTimeout(350);
  check('  the feed counts what is new', (await page.locator('.hdr .likesbtn i').innerText()).trim() === '2');
  await page.locator('.hdr .likesbtn').click(); await page.waitForTimeout(600);
  check('  and lists it in one place', await page.locator('.lknote').count() === 2
    && /liked your proof/.test(await page.innerText('#app')));
  await page.locator('.htabs button').nth(1).click();
  check('  with what you liked beside it', /Nothing liked yet/.test(await page.innerText('#app')));
  await page.locator('.htabs button').nth(0).click();
  await page.locator('.lknote').first().click(); await page.waitForTimeout(500);
  check('  a row lands on the post with its list open', await page.locator('.post').count() > 0
    && /Likes and reactions/.test(await page.innerText('#dlg')));
  await page.evaluate(() => { dlg(); location.hash = '#likes-' + S.posts[0].id; }); await page.waitForTimeout(600);
  check('  and so does a notification', await page.evaluate(() => $('#dlg').open && location.hash === ''));
  await page.evaluate(() => dlg()); await page.waitForTimeout(350);
  // The like the notification is about is newer than what the app has loaded.
  await page.evaluate(() => {
    const id = S.posts[0].id;
    S.likes = []; S.reacts = []; render();
    self.__likes = [{post_id: id, user_id: 'u2', created_at: new Date().toISOString()}];
    location.hash = '#likes-' + id;
  });
  await page.waitForTimeout(1500);
  check('    whose list catches up with the like it is about', /Sam/i.test(await page.innerText('#dlg'))
    && !/No likes yet/.test(await page.innerText('#dlg')), await page.innerText('#dlg'));
  await page.evaluate(() => dlg()); await page.waitForTimeout(350);
  await page.evaluate(() => { goTarget('#likes-' + S.posts[0].id); dlg(); });
  await page.waitForTimeout(1500);
  check('    and one already closed stays closed', !await page.evaluate(() => $('#dlg').open));
});

// ---- your own like on your own comment
await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  await page.evaluate(() => {
    S.comments = [{id: 802, postId: S.posts[0].id, userId: 'u1', body: 'mine', ts: Date.now() - 6e5}];
    S.clikes = []; render();
  });
  const heart = page.locator('.clist .c .clk').first();
  await heart.click(); await page.waitForTimeout(300);
  check('your own comment can be liked', await heart.evaluate(b => b.classList.contains('on')));
  await heart.click(); await page.waitForTimeout(300);
  check('  and a second tap takes it back', !await heart.evaluate(b => b.classList.contains('on'))
    && !await page.evaluate(() => $('#dlg').open) && (await page.evaluate(() => self.__clikes)).length === 0);
  await page.evaluate(() => { S.clikes = [{c: 802, u: 'u2'}]; render(); });
  await heart.click(); await page.waitForTimeout(300);
  check('  once somebody else likes it, the heart shows who', /Liked this comment[\s\S]*Sam/i.test(await page.innerText('#dlg')));
});

// ---- reactions
// More than a like: several different ones on the same post, from several people, sitting
// in the corner of it rather than in a list underneath.
await withPage(SIGNED_IN, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const reel = page.locator('.post .reel').first();
  check('nothing is shown on a post nobody has reacted to', await reel.locator('.reacts').count() === 0);

  await page.locator('.post .acts .react').first().click();
  await page.waitForTimeout(200);
  check('the react button offers a set to choose from', await page.locator('.post .reactpick button').count() >= 5);
  await page.locator('.post .reactpick button').first().click();
  await page.waitForTimeout(300);
  check('  picking one puts it on the post', await reel.locator('.reacts button').count() === 1,
    await reel.locator('.reacts').innerText().catch(() => '(none)'));
  check('    and the picker goes away', await page.locator('.post .reactpick').count() === 0);
  check('    with it really sent', (await page.evaluate(() => self.__reacts)).length === 1,
    JSON.stringify(await page.evaluate(() => self.__reacts)));
  check('    bare, with no ring or pill around it', await page.evaluate(() => {
    const b = document.querySelector('.reel .reacts button'), c = getComputedStyle(b);
    return c.backgroundColor === 'rgba(0, 0, 0, 0)' && c.borderStyle === 'none';
  }));
  check('    and moving, not parked', await page.evaluate(() => {
    const c = getComputedStyle(document.querySelector('.reel .reacts button'));
    return c.animationName === 'bob' && parseFloat(c.animationDuration) > 0;
  }));
  check('    answering to a tap because it is yours', await reel.locator('.reacts button.mine').count() === 1);
  check('  in the corner of the clip, and inside it', await page.evaluate(() => {
    const r = document.querySelector('.reel .reacts'), reel = document.querySelector('.reel');
    if (!r || !reel) return false;
    const a = r.getBoundingClientRect(), b = reel.getBoundingClientRect();
    return a.left < b.left + b.width / 2 && a.bottom <= b.bottom + 1 && a.top >= b.top - 1;
  }));

  // Two people with the same one is two of them floating, like two likes on a reel, and
  // only yours can be tapped.
  await page.evaluate(() => { const e = S.reacts[0].e; S.reacts.push({p: S.posts[0].id, u: 'u2', e}); render(); });
  await page.waitForTimeout(200);
  check('  the same one from two people floats twice', await reel.locator('.reacts button').count() === 2);
  check('    each on its own phase, so they do not move in step', await page.evaluate(() => {
    const [a, b] = document.querySelectorAll('.reel .reacts button');
    return getComputedStyle(a).animationDelay !== getComputedStyle(b).animationDelay;
  }));
  check('    and the other person\'s is not a button you can press',
    await reel.locator('.reacts button:not(.mine)').count() === 1
    && await page.evaluate(() => getComputedStyle(document.querySelector('.reel .reacts button:not(.mine)')).pointerEvents === 'none'));

  // A different one sits beside it.
  await page.locator('.post .acts .react').first().click();
  await page.waitForTimeout(150);
  await page.locator('.post .reactpick button').nth(1).click();
  await page.waitForTimeout(300);
  // Three floating now: the two 🔥 and this one. Each reaction is its own thing.
  check('  a different one floats alongside them', await reel.locator('.reacts button').count() === 3);

  // Tapping your own shows who reacted; picking it again takes it back.
  // It is bobbing, and Playwright will not press a thing that is moving. A thumb will.
  await reel.locator('.reacts button.mine').first().click({ force: true });
  await page.waitForTimeout(300);
  check('  tapping your own shows who reacted', /Likes and reactions/.test(await page.innerText('#dlg'))
    && (await page.evaluate(() => self.__reacts)).length === 2);
  await page.evaluate(() => dlg()); await page.waitForTimeout(350);
  await page.locator('.post .acts .react').first().click();
  await page.waitForTimeout(150);
  await page.locator('.post .reactpick button').first().click();
  await page.waitForTimeout(300);
  check('  and picking it again takes it back', (await page.evaluate(() => self.__reacts)).length === 1,
    JSON.stringify(await page.evaluate(() => self.__reacts)));

  // Nothing around them. A clipped or filtered box over a playing video shows up on iOS as a
  // faint darker rectangle with an edge, and the bob carried the emoji into that edge.
  check('  nothing around them that could clip or tint them', await page.evaluate(() => {
    const r = document.querySelector('.reel .reacts'), c = getComputedStyle(r);
    const b = getComputedStyle(r.querySelector('button'));
    return c.overflow === 'visible' && c.backgroundColor === 'rgba(0, 0, 0, 0)' && c.backdropFilter === 'none'
      && b.filter === 'none';
  }));

  // A crowd of them is capped and stays inside the post, none cut off the top or the bottom.
  await page.evaluate(() => {
    for (let i = 0; i < 12; i++) S.reacts.push({p: S.posts[0].id, u: 'u' + (i + 3), e: '💪'}); render();
  });
  await page.waitForTimeout(200);
  const crowd = await page.evaluate(() => {
    const reel = document.querySelector('.reel').getBoundingClientRect();
    const bs = [...document.querySelectorAll('.reel .reacts button')].map(b => b.getBoundingClientRect());
    return {n: bs.length, out: bs.filter(r => r.top < reel.top || r.bottom > reel.bottom || r.left < reel.left).length};
  });
  check('  a crowd of them is capped', crowd.n === 10, JSON.stringify(crowd));
  check('    and every one sits inside the post, whole', crowd.out === 0, JSON.stringify(crowd));
});

// A notification is worth tapping only if it lands on the thing it is about.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { location.hash = `#post-${S.posts[0].id}`; });
  await page.waitForTimeout(500);
  check('a link to a post scrolls to that post', await page.evaluate(() => {
    const el = document.querySelector(`[data-post="${S.posts[0].id}"]`);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.top < innerHeight && r.bottom > 0;
  }));
  check('  and tidies the address up behind itself', await page.evaluate(() => location.hash) === '');
  await page.evaluate(() => { location.hash = '#friends'; });
  await page.waitForTimeout(400);
  check('  a link to friends goes to friends', await page.evaluate(() => S.tab) === 'friends');
});

// ---- notifications nobody was ever offered
// They were opt-in behind a card at the foot of the Profile tab, which is opt-in by
// nobody: a whole group can go months without one and assume the app has none.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { S.push = 'off'; render(); });
  await page.waitForTimeout(200);
  const txt = await page.innerText('#app');
  check('the feed offers notifications rather than hiding them in Profile',
    /Turn on notifications/i.test(txt), txt.slice(0, 400));
  check('  with a way to say no', await page.locator('#app button:has-text("Not now")').count() === 1);

  await page.locator('#app button:has-text("Not now")').click();
  await page.waitForTimeout(200);
  check('  which is remembered rather than asked again on the next render',
    !/Turn on notifications/i.test(await page.innerText('#app')));
  check('    and remembered past a reload', await page.evaluate(() => !!localStorage.getItem('quota.pushask')));
});

await withPage(SIGNED_IN, async page => {
  await settle(page);
  for (const state of ['on', 'denied', 'install', 'unsupported']) {
    await page.evaluate(s => { S.push = s; render(); }, state);
    check(`  nothing is asked when notifications are ${state}`,
      !/Turn on notifications/i.test(await page.innerText('#app')), state);
  }
});

// Turning them off should not mean going to find the phone's settings, and a switch that
// covers five different things has to say which five.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  // openSettings() asks the browser what the real state is and overwrites whatever was
  // set, so land on the screen first and say what to draw after.
  await page.evaluate(() => { S.tab = 'profile'; S.open = null; S.settings = true; S.push = 'on'; render(); });
  await page.waitForTimeout(300);
  const row = page.locator('#app .li:has-text("Notifications")');
  check('Settings can turn notifications off without leaving the app',
    await row.locator('.sw.on').count() === 1 && /disablePush/.test(await row.getAttribute('onclick') || ''));
  const txt = await page.locator('#app .pushabout').innerText();
  check('  saying what it covers rather than just "on"',
    /friend request/i.test(txt) && /comments, likes/i.test(txt) && !/\n/.test(txt.trim()), txt);

  await page.evaluate(() => { S.push = 'off'; render(); });
  await page.waitForTimeout(200);
  const off = await page.locator('#app .pushabout').innerText();
  const offRow = page.locator('#app .li:has-text("Notifications")');
  check('  and still saying it when they are off, so you know what you are missing',
    /friend request/i.test(off) && await offRow.locator('.sw:not(.on)').count() === 1
    && /enablePush/.test(await offRow.getAttribute('onclick') || ''), off);

  await page.evaluate(() => { S.push = 'denied'; render(); });
  await page.waitForTimeout(200);
  const denied = await page.innerText('#app');
  check('  but pointing at the phone when the phone is what refused',
    /Settings/.test(denied) && !/Turn off/.test(denied));
});

// Somebody with notifications on was shown the card for as long as it took to find that
// out. It waits for the answer now, so it never shows for them at all.
const PUSH_ON = `
  self.__nudged = false;
  try { Object.defineProperty(Notification, 'permission', { get: () => 'granted' }); } catch (e) {}
  if (!self.PushManager) self.PushManager = function () {};
  const slow = () => new Promise(r => setTimeout(() => r({ endpoint: 'https://push.example/1' }), 900));
  try { Object.defineProperty(navigator.serviceWorker, 'ready', { get: () => Promise.resolve({ pushManager: { getSubscription: slow } }) }); } catch (e) {}
  addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
    if (/Turn on notifications/.test(document.body.innerText)) self.__nudged = true;
  }).observe(document.body, { subtree: true, childList: true, characterData: true }));
`;
await withPage({ ...SIGNED_IN, initScript: PUSH_ON }, async page => {
  await settle(page);
  await page.waitForFunction(() => S.push === 'on', null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('with notifications on, the card asking to turn them on never appears', await page.evaluate(() => S.push === 'on' && !self.__nudged),
    await page.evaluate(() => S.push));
});
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { S.push = 'checking'; render(); });
  check('  nor while the check is still out', !/Turn on notifications/i.test(await page.innerText('#app')));
  await page.evaluate(() => { S.tab = 'profile'; S.open = null; S.settings = true; render(); });
  await page.waitForTimeout(200);
  const row = page.locator('#app .li:has-text("Notifications")');
  check('  and Settings says "Checking…" rather than showing the switch off', /Checking…/.test(await row.innerText())
    && await row.locator('.sw').count() === 0 && !(await row.getAttribute('onclick')) && await page.locator('#app .pushabout').count() === 0);
});

// ---- a clip before it is played
// It shows its still and nothing else: no source, nothing fetched, until somebody taps it.
// Every clip on the way past used to load its opening and decode a frame of it, which is
// most of what a feed downloaded.
await withPage({ ...SIGNED_IN, posters: true }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const shown = await page.evaluate(() => {
    const v = document.querySelector('.reel video.proof');
    return {poster: (v.getAttribute('poster') || '').slice(0, 10), src: v.getAttribute('src'), ready: v.readyState, preload: v.preload};
  });
  check('a clip waiting to be played shows its still and fetches nothing',
    shown.poster === 'data:image' && shown.src === null && shown.ready === 0 && shown.preload === 'none', JSON.stringify(shown));
});

// ---- proof can be a picture
// Nothing new is stored for it: which one a post is, is read off the file, so every post
// that already exists is still a clip.
await withPage({ ...SIGNED_IN, photos: true }, async page => {
  await settle(page);
  const kinds = await page.evaluate(() => S.posts.slice(0, 2).map(p => `${p.path}:${isPhoto(p) ? 'photo' : 'clip'}`));
  check('a jpg is a picture and an mp4 is not', kinds.join(' ') === 'p.mp4:clip p.jpg:photo', kinds.join(' '));

  const reels = page.locator('.post .reel');
  check('  the picture is drawn as one, not put in a player',
    await reels.nth(1).locator('img').count() === 1 && await reels.nth(1).locator('video').count() === 0);
  check('    with no play button over it', await reels.nth(1).locator('.play').count() === 0);
  check('  and the clip is still a clip', await reels.nth(0).locator('video').count() === 1);
  check('  a picture waits to be near the screen like everything else',
    await reels.nth(1).locator('img').getAttribute('data-src') !== null);
});

// A picture that will not load says so in its own words.
await withPage({ ...SIGNED_IN, photos: true, noSign: true, resignFails: true }, async page => {
  await settle(page);
  await page.evaluate(() => {
    const im = document.querySelectorAll('.post .reel img')[0];
    clipBust(im, S.posts.find(p => isPhoto(p)).id, false);
  });
  await page.waitForTimeout(500);
  check('a picture that will not load is called a picture',
    /picture could not be loaded/.test(await page.locator('.reel.bust p').first().innerText()),
    await page.locator('.reel.bust p').first().innerText());
});

// The roll. A phone that honours `capture` never offers it, but plenty do not and no
// desktop does, so what comes back is checked rather than trusted. Playwright's setFiles
// writes the buffer to a temp file, so a take is naturally fresh; an old one is made old
// on the way in, which is exactly what a file off the roll looks like.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await openForm(page);
  await page.locator('#dlg input[name=amount]').fill('20');
  // Nothing recorded yet: Post has nothing to send.
  await page.locator('#dlg button.primary').click();
  await page.waitForTimeout(400);
  check('posting with no take asks for one', alerts.some(a => /tap Record/i.test(a)), alerts.join(' | '));

  // A file written last week, handed to the camera input.
  await page.evaluate(() => { self.__realCamPicked = camPicked; });
  await giveTake(page, { name: 'old.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1024, 3) });
  await page.evaluate(() => { recorded = null; camAt = Date.now();
    const f = new File([new Uint8Array(1024)], 'roll.mp4', { type: 'video/mp4', lastModified: Date.now() - 7 * 864e5 });
    const dt = new DataTransfer(); dt.items.add(f);
    const i = document.querySelector('#camin'); i.files = dt.files; i.dispatchEvent(new Event('change'));
  });
  await page.waitForTimeout(500);
  check('  a file older than the camera session is refused',
    alerts.some(a => /filmed just now/i.test(a)), alerts.join(' | '));
  check('    and is not held as the take', await page.evaluate(() => recorded === null));

  // And with no camera session behind it at all.
  await page.evaluate(() => { recorded = null; camAt = 0;
    const f = new File([new Uint8Array(1024)], 'sneak.mp4', { type: 'video/mp4', lastModified: Date.now() });
    const dt = new DataTransfer(); dt.items.add(f);
    const i = document.querySelector('#camin'); i.files = dt.files; i.dispatchEvent(new Event('change'));
  });
  await page.waitForTimeout(500);
  check('  a fresh file with no camera session behind it is refused too',
    await page.evaluate(() => recorded === null));
});

// An account in no group is finished on one screen and nowhere else: Quota on your own is
// a note-taking app with a camera.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  const html = await page.innerHTML('#app');
  check('an account with no group is held on one screen', /Find your crew/.test(html) && /Quota works in groups\. Join one, or start your own\./.test(html), html.slice(0, 300));
  check('  with a way to start one and a way to take an invite',
    (await page.locator('#app .way b').allInnerTexts()).join('|') === 'Find a group|I have an invite link|Start a group');
  check('  and a way out, which is not the feed', await page.locator('button:has-text("Log out")').count() === 1);
  check('  the feed is not reachable behind it', !/class="post"/.test(html));
});

// The link. Opened by somebody who is already signed in, it just puts them in the group.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.evaluate(() => { setPending('abc123XYZ789'); return takePendingJoin(); });
  await page.waitForTimeout(900);
  check('an invite link taken while signed in joins the group',
    !/Find your crew/.test(await page.innerHTML('#app')), 'still gated after joining');
  check('  and does not leave the code lying about', await page.evaluate(() => pendingJoin()) === '');
});

// A link that has been rotated out from under whoever forwarded it says so, once.
await withPage({ ...NO_WHEEL, noGroup: true }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { setPending('deadcode0000'); return takePendingJoin(); });
  await page.waitForTimeout(700);
  check('a dead invite link says so', alerts.some(a => /expired or was replaced/.test(a)), alerts.join(' | '));
  check('  and is not carried around afterwards', await page.evaluate(() => pendingJoin()) === '');
});

// The same link opened by somebody already signed in (the app opening on it, or a tab that
// was running) asks first, on a screen that says which group.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.evaluate(() => { setPending('samSAM123456'); return takePendingJoin(true); });
  await page.waitForTimeout(500);
  const html = await page.innerHTML('#app');
  check('an invite opened while signed in asks first: Join Mornings?', /Join Mornings\?/.test(html), html.slice(0, 300));
  check('  naming who sent it, what the group does and how many are in it',
    /Sam invited you/.test(html) && />50 pushups a day</.test(html) && />2 people</.test(html));
  check('  with Join group and Not now', await page.locator('button:has-text("Join group")').count() === 1
    && await page.locator('button:has-text("Not now")').count() === 1);
  check('  and nothing joined before the answer', await page.evaluate(() => !self.__joined && pendingJoin() === 'samSAM123456'));
  await page.locator('button:has-text("Join group")').click();
  await page.waitForTimeout(900);
  check('  Join group joins, through the same path: friends with the sender too',
    await page.evaluate(() => self.__joined === true && self.__friended === 'u2' && pendingJoin() === '' && !S.askJoin && S.open === 1));
});
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.evaluate(() => { setPending('samSAM123456'); return takePendingJoin(true); });
  await page.waitForTimeout(500);
  await page.locator('button:has-text("Not now")').click();
  await page.waitForTimeout(300);
  check('  Not now joins nothing and lets the code go',
    await page.evaluate(() => !self.__joined && pendingJoin() === '' && !S.askJoin)
    && /Find your crew/.test(await page.innerHTML('#app')));
});
// Already in it: no question, just the group, and a word saying so.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { setPending('abc123XYZ789'); return takePendingJoin(true); });
  await page.waitForTimeout(500);
  check('an invite to a group you are already in opens it without asking',
    await page.evaluate(() => !S.askJoin && S.open === 1 && pendingJoin() === '' && !self.__joined));
  check('  and says so', /You're already in Mornings/.test(await page.textContent('#toast')), await page.textContent('#toast'));
});
// A dead one opened while signed in: the words it always had, never a blank screen.
await withPage({ ...NO_WHEEL, noGroup: true }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { setPending('deadcode0000'); return takePendingJoin(true); });
  await page.waitForTimeout(700);
  check('a dead invite opened while signed in says so, and asks nothing',
    alerts.some(a => /expired or was replaced/.test(a)) && await page.evaluate(() => !S.askJoin && pendingJoin() === ''), alerts.join(' | '));
  check('  and the screen is not blank', /Find your crew/.test(await page.innerHTML('#app')));
});
// What the App Store hand-off leaves on the clipboard, read back by the app. Exactly that,
// with a code exactly twelve long, and nothing else counts.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const got = await page.evaluate(() => ({
    ok: clipCode('quota-invite:samSAM123456'),
    short: clipCode('quota-invite:samSAM12345'),
    long: clipCode('quota-invite:samSAM1234567'),
    other: clipCode('shopping list: eggs, milk'),
    link: clipCode('https://app.hitquota.app/join/samSAM123456'),
    bare: clipCode('samSAM123456'),
    padded: clipCode(' quota-invite:samSAM123456'),
  }));
  check('the clipboard is read as an invite only when it is quota-invite: and a code',
    got.ok === 'samSAM123456' && !got.short && !got.long && !got.other && !got.link && !got.bare && !got.padded, JSON.stringify(got));
});
// The App Store hand-off is off while APP_STORE_URL is empty, even for exactly the person it
// is for: an invite, in Safari, on an iPhone, without the app.
const IPHONE = `Object.defineProperty(navigator, 'userAgent', {get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'});`;
await withPage({ wheel: false, initScript: IPHONE }, async page => {
  await page.route(u => u.pathname === '/' && u.searchParams.has('nostore'), async r => {
    const res = await r.fetch();
    r.fulfill({ response: res, body: (await res.text()).replace("const APP_STORE_URL = 'https://apps.apple.com/app/id6845657208';", "const APP_STORE_URL = '';") });
  });
  await page.goto(`${base}/?local&nostore#join-samSAM123456`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  const html = await page.innerHTML('#app');
  check('with APP_STORE_URL empty an invite in Safari on an iPhone looks as it always did',
    await page.evaluate(() => APP_STORE_URL === '' && isIOS() && !storeHandoff())
    && /Sam invited you to Mornings/.test(html) && /Create an account/.test(html) && !/Get the Quota app|Continue on the web|App Store/.test(html), html.slice(0, 400));
  check('  and after joining it is the home screen steps, not the App Store',
    await page.evaluate(() => !/App Store/.test(installView({gid: 'x', inviter: 'Sam'})) && /Add to Home Screen/.test(installView({gid: 'x', inviter: 'Sam'}))));
});
// With it set, and CLIP_HANDOFF off as shipped, the same person joins on the web first and
// gets the App Store after: one button, and nothing on the clipboard.
let copied = '';
await withPage({ wheel: false, initScript: IPHONE + `navigator.clipboard.writeText = t => self.__copy(t);` }, async page => {
  await page.exposeFunction('__copy', t => { copied = t; });
  let went = '';
  await page.route('https://apps.apple.com/**', r => { went = r.request().url(); r.fulfill({ body: 'store' }); });
  await page.goto(`${base}/?local#join-samSAM123456`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  const html = await page.innerHTML('#app');
  check('APP_STORE_URL is the real listing', await page.evaluate(() => APP_STORE_URL) === 'https://apps.apple.com/app/id6845657208');
  check('with CLIP_HANDOFF off the invite has one way in, by email, and no App Store button yet',
    await page.evaluate(() => !CLIP_HANDOFF && !storeHandoff()) && /class="primary"[^>]*>Create an account/.test(html)
    && (html.match(/class="primary"/g) || []).length === 1
    && !/Get the Quota app|Continue on the web|class="oauth/.test(html), html.slice(0, 600));
  check('  and says the app comes next, without repeating a button', /Then download the app\. Your group will be waiting\./.test(html)
    && !/right after|home screen/.test(html), html.slice(0, 600));
  const after = await page.evaluate(() => installView({gid: 'x', inviter: 'Sam'}));
  check('  and after joining in Safari the next step is a button to the App Store',
    /href="https:\/\/apps\.apple\.com\/app\/id6845657208"[^>]*>Get Quota on the App Store/.test(after) && !/Add to Home Screen/.test(after), after.slice(0, 600));
});
// CLIP_HANDOFF turned on: the app first, with the code on the clipboard, and no line under it.
await withPage({ wheel: false, initScript: IPHONE + `navigator.clipboard.writeText = t => self.__copy(t);` }, async page => {
  await page.exposeFunction('__copy', t => { copied = t; });
  let went = '';
  await page.route('https://apps.apple.com/**', r => { went = r.request().url(); r.fulfill({ body: 'store' }); });
  await page.route(u => u.pathname === '/' && u.searchParams.has('clip'), async r => {
    const res = await r.fetch();
    r.fulfill({ response: res, body: (await res.text()).replace('const CLIP_HANDOFF = false;', 'const CLIP_HANDOFF = true;') });
  });
  await page.goto(`${base}/?local&clip#join-samSAM123456`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  const html = await page.innerHTML('#app');
  check('with CLIP_HANDOFF on the invite offers the app first and the web second, and nothing else big',
    await page.evaluate(() => CLIP_HANDOFF && storeHandoff()) && (html.match(/class="primary"/g) || []).length === 1
    && /class="primary"[^>]*>Get the Quota app/.test(html) && /class="alt"[^>]*>Continue on the web/.test(html) && !/class="oauth/.test(html), html.slice(0, 600));
  check('  with no line under them saying the same again', !/class="invnext"/.test(html), html.slice(0, 600));
  await page.locator('button:has-text("Get the Quota app")').click();
  await page.waitForTimeout(600);
  check('  and the tap puts the code on the clipboard and goes to the App Store',
    went === 'https://apps.apple.com/app/id6845657208' && copied === 'quota-invite:samSAM123456', `${went} ${copied}`);
});

// Inside the App Store app itself, nothing ever sends anybody to the App Store: not the
// invite, not the line under it, not the step after joining. Even with an iPhone's own
// user agent and an invite waiting.
await withNative({ session: null }, async page => {
  await settle(page);
  const got = await page.evaluate(ua => {
    Object.defineProperty(navigator, 'userAgent', {get: () => ua});
    setPending('samSAM123456'); S.invited = {name: 'Mornings', inviter: 'Sam', quotas: [], members: 2};
    S.groups = [{id: 'x', name: 'Mornings'}];
    const w = welcomeView(), iv = installView({gid: 'x', inviter: 'Sam'});
    setPending(''); S.invited = undefined;
    return {ios: isIOS(), native: NATIVE, handoff: storeHandoff(), next: appStoreNext(), store: /App Store|apps\.apple\.com/.test(w + iv), line: /class="invnext"/.test(w)};
  }, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148');
  check('inside the iPhone app an invite never offers the App Store',
    got.ios && got.native && !got.handoff && !got.next && !got.store && !got.line, JSON.stringify(got));
});

// The code survives the trip through the address bar, which is where it arrives.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const got = await page.evaluate(() => {
    const out = {};
    out.whole = codeFrom('https://quota-jet.vercel.app/#join-abc123XYZ789');
    out.bare = codeFrom('abc123XYZ789');
    out.hash = codeFrom('#join-abc123XYZ789');
    out.path = codeFrom('https://app.hitquota.app/join/abc123XYZ789/');
    out.junk = codeFrom('https://example.com/nothing');
    return out;
  });
  check('a pasted invite is read as a link, a hash or a bare code',
    got.whole === 'abc123XYZ789' && got.bare === 'abc123XYZ789' && got.hash === 'abc123XYZ789' && got.path === 'abc123XYZ789',
    JSON.stringify(got));
  check('  and anything else is not a code', got.junk === '');
  // An invite has an address of its own now, so a phone can hand it to the installed app.
  const caught = await page.evaluate(() => {
    history.replaceState(null, '', '/join/pathPATH1234'); catchInvite();
    const out = {code: pendingJoin(), left: location.pathname}; setPending(''); return out;
  });
  check('  an invite at /join/<code> is caught the same way, and the address tidied after',
    caught.code === 'pathPATH1234' && caught.left === '/', JSON.stringify(caught));
});

// A clip that could not go up is not a clip to lose: it was recorded live and there is no
// filming it again later. Dropping the socket is a dropped connection, not a refusal.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => indexedDB.deleteDatabase('quota-outbox'));
  uploadReply = { status: 200, body: '{}', hold: null, drop: true };
  await submitProof(page);
  // Waited on rather than slept through: the upload is four megabytes and CI is slower
  // than this machine, which is what made a fixed 1500ms pass here and fail there.
  await page.waitForFunction(() => outbox.length > 0, null, { timeout: 20000 }).catch(() => {});
  check('a dropped upload says the clip is kept', alerts.some(a => /saved on your phone/i.test(a)), alerts.join(' | '));
  const waiting = await page.evaluate(() => outbox.length);
  check('  and it really is on the device', waiting === 1, `outbox had ${waiting}`);
  check('  with the feed saying so rather than pretending it went',
    /waiting to send/i.test(await page.innerHTML('#app')), 'no pending card on the feed');

  // On the device means in the store, not in a variable: the array is only a mirror, and
  // what has to survive the app being shut is the row underneath it. Read back through a
  // fresh query with the mirror emptied first, which is what the next launch does.
  // (A reload cannot be used here: the service worker answers it with its precached
  // index.html, which has not had the test's Supabase URL swapped into it.)
  const onDisk = await page.evaluate(async () => { outbox = []; return (await outAll()).length; });
  check('  and it is in the store, not just in memory', onDisk === 1, `the store held ${onDisk}`);
  await page.evaluate(() => readOutbox());

  // Network back. It goes on its own, and the day it was recorded for goes with it.
  uploadReply = { status: 200, body: '{}', hold: null, drop: false };
  const day = await page.evaluate(() => outbox[0].post.day);
  await page.evaluate(() => flushOutbox());
  await page.waitForFunction(() => outbox.length === 0, null, { timeout: 20000 }).catch(() => {});
  check('  then goes by itself once the network is back',
    await page.evaluate(() => outbox.length) === 0, 'still queued after a flush');
  check('    keeping the day it was recorded for', day === await page.evaluate(() => today()));
  check('    and the card goes with it', !/waiting to send/i.test(await page.innerHTML('#app')));
});
uploadReply = { status: 200, body: '{}', hold: null, drop: false };

// The still taken when a clip was recorded waits with it. A page just reopened on iOS often
// cannot decode a frame, so taking it again when the clip finally goes left it with none,
// and it sat black in the feed until somebody tapped it.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => indexedDB.deleteDatabase('quota-outbox'));
  lastPoster = null;
  await page.evaluate(async () => {
    const g = S.groups[0];
    const jpeg = new Uint8Array(604).fill(7); jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
    await queuePost({ group_id: g.id, user_id: me().id, metric: 'pushups', amount: 20, caption: '', day: today(), on_profile: false, challenge: null, spin_id: null },
      new Blob([new Uint8Array(4096).fill(7)], { type: 'video/mp4' }), null, new Blob([jpeg], { type: 'image/jpeg' }));
  });
  check('a clip put by for later keeps its still with it', await page.evaluate(async () => !!(await outAll())[0]?.poster));
  await page.evaluate(() => flushOutbox());
  await page.waitForFunction(() => outbox.length === 0, null, { timeout: 20000 }).catch(() => {});
  check('  and the still goes up beside the clip when it does',
    lastPoster && /\.mp4\.jpg$/.test(lastPoster.path) && lastPoster.bytes && lastPoster.bytes.length === 604 && lastPoster.bytes[0] === 0xff,
    lastPoster ? `${lastPoster.path} ${lastPoster.bytes && lastPoster.bytes.length} bytes` : 'no still went up');
});

// A refusal is not a dropped connection: a 413 will be a 413 again in an hour, so that one
// is reported rather than queued.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => indexedDB.deleteDatabase('quota-outbox'));
  uploadReply = { status: 413, body: JSON.stringify({ message: 'too big' }), hold: null, drop: false };
  await submitProof(page);
  await page.waitForFunction(() => self.__btn.length && !!document.querySelector('#dlg button.primary'), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
  check('a refused upload is not queued for ever', await page.evaluate(() => outbox.length) === 0,
    'a 413 went into the outbox');
  check('  and says what was wrong', alerts.some(a => /too big/.test(a)), alerts.join(' | '));
});
uploadReply = { status: 200, body: '{}', hold: null, drop: false };

// A grid that could not load used to say "Nothing here yet", which is untrue and unhelpful
// at once: it reports an empty grid to somebody whose grid is full.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { S.pro = {}; S.pro['u1'] = { loading: false, posts: [], err: true }; S.tab = 'profile'; render(); });
  await page.waitForTimeout(300);
  const html = await page.innerHTML('#app');
  check('a grid that failed to load says so', /could not be loaded/i.test(html), html.slice(0, 200));
  check('  rather than claiming it is empty', !/Nothing here yet/.test(html));
  check('  and offers the way back', await page.locator('button:has-text("Retry")').count() > 0);
});

// What leaves the app. The card is drawn here, so what it says can be read off the calls
// rather than guessed at from a PNG.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const said = await page.evaluate(async () => {
    const calls = [];
    const real = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t, ...r) { calls.push(String(t)); return real.call(this, t, ...r); };
    const blob = await streakCard({id: 1, name: 'Mornings'}, 12);
    CanvasRenderingContext2D.prototype.fillText = real;
    return { calls, size: blob ? blob.size : 0, type: blob ? blob.type : '' };
  });
  check('the streak card is a picture', said.size > 1000 && said.type === 'image/png', JSON.stringify({s: said.size, t: said.type}));
  check('  saying the number and the group name', said.calls.includes('12') && said.calls.includes('Mornings'), said.calls.join(' | '));
  check('  and carrying the app\'s name', said.calls.includes('QUOTA'), said.calls.join(' | '));
  // The whole of the brief for this card: nothing on it may assume anything about who is
  // in the group. Every word is the number, the fixed label, the group's own name, or ours.
  const allowed = new Set(['12', 'DAY STREAK', 'Mornings', 'QUOTA']);
  check('  and nothing else at all \u2014 no phrasing about who is in it',
    said.calls.every(t => allowed.has(t)), said.calls.filter(t => !allowed.has(t)).join(' | '));

  // Driven by the group's name, not by a copy of it: a different group gets a different card.
  const other = await page.evaluate(async () => {
    const calls = [];
    const real = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t, ...r) { calls.push(String(t)); return real.call(this, t, ...r); };
    await streakCard({id: 2, name: 'Evening Crew'}, 3);
    CanvasRenderingContext2D.prototype.fillText = real;
    return calls;
  });
  check('  and the next group gets its own', other.includes('Evening Crew') && other.includes('3') && !other.includes('Mornings'),
    other.join(' | '));
});

// A montage that could not be built is not shared. The stub's clips are a data: URL that
// decodes to nothing, so this is the real failure path, not a simulated one.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  const shared = await page.evaluate(async () => {
    let handed = 0;
    navigator.canShare = () => true;
    navigator.share = async () => { handed++; };
    try { await renderMontage([{url: 'data:video/mp4;base64,', day: '2026-09-01'}], () => {}); }
    catch (e) { return { threw: e.message, handed }; }
    return { threw: '', handed };
  });
  check('a montage that did not come out is not handed to anybody',
    /did not come out right|cannot put a video together/.test(shared.threw) && shared.handed === 0,
    JSON.stringify(shared));
});

// The unlock belongs to the group and happens once.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const out = await page.evaluate(async () => {
    const g = S.groups.find(x => x.id === 1);
    g.shared_at = null;
    const first = await notchShare(1);
    const second = await notchShare(1);
    return { first, second, set: !!g.shared_at };
  });
  check('the first share unlocks the group', out.first === true && out.set === true, JSON.stringify(out));
  check('  and the second does not unlock it again', out.second === false, JSON.stringify(out));
});

// Muting a group. One switch for the whole app meant somebody who found one group's chat
// noisy had to turn off the reminders the app exists for in order to quiet it.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1));
  await page.waitForTimeout(400);
  // Behind Manage since v93, with the rest of what you do to a group rather than in it.
  await page.locator('button:has-text("Manage")').click();
  const bell = page.locator('#dlg button[role=switch]:has-text("Notifications")');
  check('a group has a Notifications switch, on', await bell.getAttribute('aria-checked') === 'true');
  await bell.click();
  await page.waitForTimeout(500);
  check('  which goes off where it is, with the sheet still up', await bell.getAttribute('aria-checked') === 'false' && await page.locator('#dlg .sw.on').count() === 0);
  await page.locator('#dlg button:has-text("Done")').click();
  check('  and the group says so once it is', /Manage · muted/.test(await page.innerText('#app')),
    await page.innerText('#app').then(h => h.slice(0, 200)));
  await page.locator('button:has-text("Manage")').click();
  check('  and the switch is still off', await bell.getAttribute('aria-checked') === 'false');
  check('    with what it does and does not cover',
    /Your own reminders always come/.test(await page.innerHTML('#dlg')));
  await page.evaluate(() => dlg());
  check('    written down rather than only held on screen', await page.evaluate(() => !!self.__muted[1]));

  // It survives the round trip: the flag comes back off the membership row, not off a
  // variable this page happens to be holding.
  await page.evaluate(() => load());
  await page.waitForTimeout(900);
  check('  and comes back from the server that way', await page.evaluate(() => !!S.groups.find(g => g.id === 1).muted));
  await page.locator('button:has-text("Manage")').click();
  await bell.click();
  await page.waitForTimeout(500);
  check('  and unmutes again', await page.evaluate(() => !self.__muted[1]));
});

// ---- editing, and menus that fit
// Your own comment or message can be changed for 15 minutes after it went, and then says
// it was. A menu held open on the last comment, which the post card used to cut off
// entirely, opens upwards; one on a short message of your own stays on the screen.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { const now = Date.now();
    self.__cmts.push({ id: 760, post_id: 1, user_id: 'u2', body: 'Strong finish', created_at: new Date(now - 3e5).toISOString() });
    self.__cmts.push({ id: 761, post_id: 1, user_id: 'u1', body: 'thnaks', created_at: new Date(now - 6e4).toISOString() });
    self.__cmts.push({ id: 762, post_id: 1, user_id: 'u1', body: 'said a while ago', created_at: new Date(now - 20 * 6e4).toISOString() });
    self.__msgs.push({ id: 960, group_id: 1, a: null, b: null, user_id: 'u2', body: 'Wheel today?', created_at: new Date(now - 2e5).toISOString() });
    self.__msgs.push({ id: 961, group_id: 1, a: null, b: null, user_id: 'u1', body: 'Spinnign', created_at: new Date(now - 6e4).toISOString() });
    return load(); });
  await page.waitForTimeout(600);
  await page.evaluate(() => openPost(1));
  await page.waitForTimeout(700);
  const opts = async () => page.locator('#onewrap .reactpick.opts button').allInnerTexts();
  await page.locator('#onewrap .clist .c').last().scrollIntoViewIfNeeded();
  await page.evaluate(() => commentMenu([...document.querySelectorAll('#onewrap .clist .c')].pop()));
  await page.waitForTimeout(300);
  check('the menu on the last comment is all there, not cut off by the card', await page.evaluate(() => {
    const b = document.querySelector('#onewrap .reactpick.opts').getBoundingClientRect(), card = document.querySelector('#onewrap .post').getBoundingClientRect();
    return b.height > 100 && b.top >= card.top && b.bottom <= card.bottom + 1 && b.bottom <= innerHeight; }));
  await page.evaluate(() => { closeTrays(); commentMenu(document.querySelector('#onewrap .clist .c[data-cmt="762"]')); });
  await page.waitForTimeout(200);
  check('  and a comment of yours from 20 minutes ago can no longer be edited', !(await opts()).includes('Edit'), JSON.stringify(await opts()));
  await page.evaluate(() => { closeTrays(); commentMenu(document.querySelector('#onewrap .clist .c[data-cmt="761"]')); });
  await page.waitForTimeout(200);
  check('  one from a minute ago can', (await opts()).includes('Edit'), JSON.stringify(await opts()));
  await page.evaluate(() => { closeTrays(); commentMenu(document.querySelector('#onewrap .clist .c[data-cmt="760"]')); });
  await page.waitForTimeout(200);
  check('  and somebody else\'s never can', !(await opts()).includes('Edit'), JSON.stringify(await opts()));
  await page.evaluate(() => { closeTrays(); startEdit('comment', 761); });
  await page.waitForTimeout(300);
  const box = page.locator('#onewrap .cin [name=body]');
  check('editing a comment puts it in the box to change', await box.inputValue() === 'thnaks', await box.inputValue());
  check('  and says that is what the box is doing', /Editing/.test(await page.locator('#onewrap .replying').innerText())
    && /Save/.test(await page.locator('#onewrap .cin button.primary').innerText()));
  await box.fill('thanks');
  await page.locator('#onewrap .cin button.primary').click();
  await page.waitForTimeout(500);
  const saved = await page.evaluate(() => self.__cmts.find(c => c.id === 761));
  check('  saving it changes it, for everyone', saved.body === 'thanks' && !!saved.edited_at, JSON.stringify(saved));
  check('  and it says it was edited', /thanks\s*Edited/.test(await page.locator('#onewrap .clist .c[data-cmt="761"] span').first().innerText()));
  check('  and the box goes back to being for new comments', await box.inputValue() === ''
    && /Send/.test(await page.locator('#onewrap .cin button.primary').innerText()));
  await page.evaluate(() => closePost());
  await page.waitForTimeout(300);

  await page.evaluate(() => openChat(gKey(1)));
  await page.waitForTimeout(600);
  await page.evaluate(() => { const r = document.querySelector('#msgs .m[data-msg="961"]'); msgMenu(r, 961); });
  await page.waitForTimeout(400);
  check('a short message of yours keeps its reactions and menu on the screen', await page.evaluate(() =>
    [...document.querySelectorAll('#msgs .reactpick')].every(b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })
    && scrollX === 0 && document.querySelector('#msgs').scrollLeft === 0));
  check('  and offers to edit it', (await page.locator('#app .m .reactpick.opts button').allInnerTexts()).includes('Edit'));
  await page.locator('#app .m .reactpick.opts button:has-text("Edit")').click();
  await page.waitForTimeout(300);
  const mbox = page.locator('#app .csend [name=body]');
  check('  which puts it in the box', await mbox.inputValue() === 'Spinnign', await mbox.inputValue());
  await mbox.fill('Spinning');
  await page.locator('#app .csend button.primary').click();
  await page.waitForTimeout(500);
  const m = await page.evaluate(() => self.__msgs.find(x => x.id === 961));
  check('  and saving changes it, marked as edited', m.body === 'Spinning' && !!m.edited_at
    && /Edited/.test(await page.locator('#msgs .m[data-msg="961"] .say').innerText()), JSON.stringify(m));
  await page.evaluate(() => { const r = document.querySelector('#msgs .m[data-msg="960"]'); msgMenu(r, 960); });
  await page.waitForTimeout(200);
  check('  somebody else\'s message cannot be edited', !(await page.locator('#app .m .reactpick.opts button').allInnerTexts()).includes('Edit'));
});

// ---- no ring around a menu's first option when a tap opened it
// Opening a sheet moves focus into it, and Safari and the iOS app count that as keyboard
// focus after a tap (a tap on a button focuses nothing there, so nothing says "pointer"),
// which drew the green ring around the first option of the three dots and of Help.
// Chromium decides the other way, so the browser's verdict is forced through DevTools to
// what WebKit decides, and what is checked is that the ring is only drawn for keys.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
  // What the focused element draws once the browser calls its focus keyboard focus.
  const ringOnFocused = async () => {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    await page.evaluate(() => document.activeElement.setAttribute('data-ringcheck', ''));
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-ringcheck]' });
    await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
    const r = await page.evaluate(() => { const a = document.activeElement; a.removeAttribute('data-ringcheck');
      return { what: a.tagName + ' ' + (a.textContent || a.getAttribute('aria-label') || '').trim().slice(0, 24), inSheet: !!a.closest('dialog'),
        outline: getComputedStyle(a).outlineStyle }; });
    await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
    return r;
  };
  const shut = async () => { await page.evaluate(() => { dlg(); if ($('#cam').open) camClose(); }); await page.waitForTimeout(400); };
  const tapped = () => page.evaluate(() => document.documentElement.classList.contains('tapped'));

  await page.locator('#app button.more').first().click();
  await page.waitForTimeout(400);
  let r = await ringOnFocused();
  check('a tap on the three dots focuses the menu\'s first option', r.inSheet && /^BUTTON/.test(r.what), JSON.stringify(r));
  check('  and draws no ring around it, even where the browser calls that keyboard focus', r.outline === 'none', JSON.stringify(r));
  await shut();
  await page.locator('.helpbtn').first().click();
  await page.waitForTimeout(400);
  r = await ringOnFocused();
  check('the same for the help button', r.inSheet && r.outline === 'none', JSON.stringify(r));
  await shut();
  // Every other sheet opens through dlg(), and the camera and the cropper are dialogs of
  // their own; the rule is the page's, so any of them opened after a tap is the same.
  await page.locator('#app button.more').first().click();
  await page.waitForTimeout(300);
  await page.evaluate(() => openCam('post'));
  await page.waitForTimeout(800);
  r = await ringOnFocused();
  check('  and for the camera', r.outline === 'none' && await page.evaluate(() => $('#cam').contains(document.activeElement)), JSON.stringify(r));
  await shut();

  // Typing is not moving around the page: a tap into a field and a few letters keep it a tap.
  await page.locator('#app .cin [name=body]').first().click();
  await page.keyboard.type('ok');
  check('typing in a field still counts as tapping', await tapped());
  await page.locator('#app .cin [name=body]').first().fill('');

  // With keys, the ring is back: Tab, and Enter on the dots, opens it with the first option ringed.
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Tab');
  check('a Tab puts the ring back', !(await tapped()));
  await page.evaluate(() => document.querySelector('#app button.more').focus());
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  r = await page.evaluate(() => { const a = document.activeElement; return { inSheet: !!a.closest('dialog'), fv: a.matches(':focus-visible'), outline: getComputedStyle(a).outlineStyle }; });
  check('  so opening the menu from the keyboard rings its first option', r.inSheet && r.fv && r.outline === 'solid', JSON.stringify(r));
  await shut();
});

// ---- text invites
// The sheet. "Text an invite" is a real sms: link rather than a button that fetches and then
// navigates, because iOS may refuse a navigation that happens after an await.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => inviteDlg(1));
  await page.waitForFunction(() => !!document.querySelector('#dlg a.textbtn'), null, { timeout: 8000 }).catch(() => {});
  const href = await page.locator('#dlg a.textbtn').getAttribute('href').catch(() => '');
  const body = href ? decodeURIComponent(href.split('body=')[1] || '') : '';
  check('texting an invite opens Messages with it already written', /^sms:\?&body=/.test(href || ''), href);
  check('  from you, to that group, saying what it does', /^Ari invited you to Mornings on Quota: 50 pushups a day\. Post proof before midnight/.test(body)
    && !/proof or it didn/i.test(body), body);
  check('  with your own link in it, not the group\'s', /\/join\/mine12345678$/.test(body), body);
  check('  and another way to share beside it', await page.locator('#dlg button:has-text("More")').count() === 1);
});

// The example crews. Off by default: a visitor with nothing in the address gets the
// welcome screen exactly as before.
await withPage({ wheel: false }, async page => {
  await page.waitForTimeout(1200);
  const html = await page.innerHTML('#app');
  check('signed out, with the example off, the welcome screen is first', /Pick a daily goal/.test(html) && !/class="demo"/.test(html), html.slice(0, 200));
});

// ?demo shows it anyway, and every tap on it is the example's own: nothing reaches Supabase.
await withPage({ wheel: false }, async page => {
  await page.goto(`${base}/?local&demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app .demo', { timeout: 5000 }).catch(() => {});
  // From here on, anything the page asks of Supabase is counted: the library's calls, and
  // anything over the network to where it lives.
  const asked = [];
  page.on('request', r => { if (/\/(rest|auth|functions|storage)\/v1\/|supabase\.co/.test(r.url())) asked.push(r.url()); });
  await page.evaluate(() => {
    self.__sbCalls = [];
    const spy = (o, k) => { const f = o[k]; o[k] = (...a) => { self.__sbCalls.push(k); return f.apply(o, a); }; };
    ['from', 'rpc', 'channel'].forEach(k => spy(sb, k));
    spy(sb.storage, 'from'); spy(sb.functions, 'invoke');
  });
  const txt = await page.innerText('#app').catch(() => '');
  check('?demo opens on an example crew', /EXAMPLE CREW/i.test(txt) && /Morning Grind/.test(txt), txt.slice(0, 200));
  check('  led by the longest streak in it', /30\s*day streak/i.test(txt) && /Maya's, the longest in this crew/.test(txt));
  check('  with the crew bonus', /Crew bonus: 4 days everyone showed up/.test(txt));
  check('  today\'s proof locked, as it is for anybody who has not posted', await page.locator('#app .demo .lockedreel').count() >= 1
    && /Maya did \+100 pushups today/.test(txt));
  check('  and no invite, manage, recaps, back link or tab bar', !/Invite a friend|Manage|Recaps/.test(txt)
    && await page.locator('#app .demo .gback').count() === 0 && await page.locator('#bar').isHidden());
  check('  with a way to start, pinned at the bottom', /This is a real crew, set up as an example/.test(txt) && /Start your crew/.test(txt));
  await page.locator('#app .demo .dchips button:has-text("Reading")').click();
  await page.waitForTimeout(200);
  check('  the chips switch crews', /Night Owls Book Club/.test(await page.innerText('#app')));
  await page.locator('#app .demo .dchips button:has-text("Pushups")').click();
  await page.waitForTimeout(200);
  await page.locator('#app .demo .post .lk').first().click();
  await page.waitForTimeout(400);
  const sheet = await page.locator('#dlg').innerText().catch(() => '');
  check('liking a post in the example asks you to join', /Join to cheer \w+ on/.test(sheet) && /Keep looking/.test(sheet), sheet);
  await page.locator('#dlg button:has-text("Keep looking")').click();
  await page.waitForTimeout(400);
  check('  and Keep looking leaves you where you were', !(await page.locator('#dlg').evaluate(d => d.open)) && await page.locator('#app .demo').count() === 1);

  // The full screen: a clip at a time, up for the next, sideways for the next crew.
  await page.locator('#app .demo .reel').first().click();
  await page.waitForSelector('#dview', { timeout: 2000 }).catch(() => {});
  const at = () => page.evaluate(() => DV && { c: DV.c, i: DV.i, end: DV.end, who: (document.querySelector('#dview .dinfo b') || {}).textContent });
  const first = await at();
  check('tapping a clip opens it full screen', !!first && first.c === 0 && first.i === 0 && /Swipe up for the next one/.test(await page.innerText('#dview')), JSON.stringify(first));
  check('  newest first, today\'s still locked', await page.locator('#dview .lockedreel').count() === 1);
  const swipe = async (dx, dy) => { await page.mouse.move(400, 400); await page.mouse.down(); await page.mouse.move(400 + dx, 400 + dy, { steps: 5 }); await page.mouse.up(); await page.waitForTimeout(150); };
  await swipe(0, -220);
  const second = await at();
  check('  swiping up moves to the next post', second.c === 0 && second.i === 1 && second.who !== first.who, JSON.stringify(second));
  check('    and the hint is only on the first', !/Swipe up for the next one/.test(await page.innerText('#dview')));
  await swipe(-220, 0);
  const crew2 = await at();
  check('  swiping sideways moves to the next crew', crew2.c === 1 && crew2.i === 0 && /Night Owls Book Club/.test(await page.innerText('#dview')), JSON.stringify(crew2));
  const unlocked = await page.evaluate(() => { const p = demoPosts(1).find(x => x.day !== today()); DV.i = demoPosts(1).indexOf(p); demoShow(); return document.querySelector('#dview').innerText; });
  check('  an unlocked one shows the badge, the day and the crew', /\+\d+ pages/i.test(unlocked) && /· day \d+/.test(unlocked) && /4 people · 8 days everyone showed up/.test(unlocked), unlocked.slice(0, 300));
  // Four seen so far; the fifth, then Your turn in place of a sixth.
  await swipe(0, -220);
  await swipe(0, -220);
  const turn = await page.innerText('#dview').catch(() => '');
  check('"Your turn" comes after five posts', /YOUR TURN/i.test(turn) && /Do one now\. It takes a minute\./.test(turn) && /5 of 5/i.test(turn) && /Log in/.test(turn), turn.slice(0, 300));
  check('  with the pick the crew last watched does, already chosen', await page.evaluate(() => turnPicks()[+document.querySelector('#dview input[name=dpick]:checked').value].metric) === 'pages'
    && /Start: Read 2 pages/.test(turn));
  await page.locator('#dview .dpick:has-text("A 1-minute plank")').click();
  check('  and the button follows a new pick', /Start: A 1-minute plank/.test(await page.innerText('#dview .dgo')));
  await page.locator('#dview .dpick:has-text("20 squats")').click();
  await page.locator('#dview .dgo').click();
  const rec = await page.innerText('#dview');
  check('  Start says what it is, and that it is only practice', /20 squats/i.test(rec) && /Practice only\. Nothing is posted until you say so\./.test(rec)
    && await page.locator('#dview button:has-text("Record")').count() === 1 && await page.locator('#dview button:has-text("Photo")').count() === 1, rec.slice(0, 300));
  await page.locator('#dview button:has-text("Record")').click();
  await page.waitForTimeout(600);
  check('  and Record is the same camera a post uses, with the pick on it', await page.locator('#cam').evaluate(d => d.open)
    && /20 squats/i.test(await page.innerText('#campract').catch(() => '')) && /Practice only/.test(await page.innerText('#campract').catch(() => '')));
  await page.evaluate(() => camClose());
  // What the camera hands back, down the same road any take comes back by.
  await page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 120, height: 150 });
    c.getContext('2d').fillRect(0, 0, 120, 150);
    const b = await new Promise(r => c.toBlob(r, 'image/jpeg'));
    camFor = 'practice'; camAt = Date.now() - 1000;
    await camPicked({ files: [new File([b], 'take.jpg', { type: 'image/jpeg', lastModified: Date.now() })], value: '' });
  });
  await page.waitForTimeout(300);
  const done = await page.innerText('#dview').catch(() => '');
  check('the practice comes back as your first proof', /NICE\. THAT'S YOUR FIRST PROOF/i.test(done) && /\+20 squats/i.test(done)
    && await page.locator('#dview .dproof img').count() === 1, done.slice(0, 300));
  check('  under what a crew does when you post, said as what would happen', /What your crew does when you post/i.test(done)
    && /Reactions on your proof/.test(done) && /"let's go" in the comments/.test(done) && /Today's posts unlock for you/.test(done) && /Counts toward today's goal/.test(done));
  const kept = await page.evaluate(async () => { const t = await takeTx('readonly', st => st.get('practice')); return t && { ...t, file: t.file && t.file.size }; });
  check('  kept on the phone, with what it was and the day', !!kept && kept.metric === 'squats' && kept.amount === 20 && kept.day === await page.evaluate(() => today()) && kept.file > 0,
    JSON.stringify(kept));
  await page.locator('#dview button:has-text("Keep looking")').click();
  await page.waitForTimeout(200);
  check('  Keep looking goes back to the example, and the practice stays', await page.locator('#dview').isHidden() && await page.locator('#app .demo').count() === 1
    && !!(await page.evaluate(() => takeTx('readonly', st => st.get('practice')))));
  await page.evaluate(() => { demoOpen(demoPosts(0)[0].id); DV.mode = 'done'; demoShow(); });
  await page.locator('#dview button:has-text("Save it and start your crew")').click();
  await page.waitForTimeout(300);
  check('  and Save it goes to the ways to sign up', /Create an account/.test(await page.innerText('#app')));
  await page.locator('#app .welcome .aback').click();
  await page.waitForTimeout(300);
  check('nothing in the example or the practice asked Supabase for anything', asked.length === 0 && (await page.evaluate(() => self.__sbCalls)).length === 0,
    JSON.stringify({ asked, calls: await page.evaluate(() => self.__sbCalls) }));
  await page.locator('#app .demo .dfoot button:has-text("Start your crew")').click();
  await page.waitForTimeout(300);
  const ways = await page.innerText('#app');
  check('Start your crew reaches the ways to sign up', /Create an account/.test(ways) && /By continuing you agree/.test(ways) && await page.locator('#dview').isHidden(), ways.slice(0, 200));
  await page.locator('#app .welcome .aback').click();
  await page.waitForTimeout(300);
  check('  with a way back to the example', await page.locator('#app .demo').count() === 1);
  await page.locator('#app .demo .dbar button:has-text("Log in")').click();
  await page.waitForTimeout(300);
  check('Log in reaches logging in', /Welcome back/.test(await page.innerText('#app')));
});

// "Your turn" at the end, too, when five posts never came first; and the pick follows the crew.
await withPage({ wheel: false }, async page => {
  await page.goto(`${base}/?local&demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app .demo', { timeout: 5000 }).catch(() => {});
  await page.evaluate(() => { DEMO.c = 2; demoOpen(demoPosts(2).at(-1).id); demoStep(1); });
  check('"Your turn" comes at the end of the last crew', (await page.evaluate(() => DV.mode)) === 'turn' && /Do one now/.test(await page.innerText('#dview')));
  check('  with squats picked for a crew that is neither pushups nor reading', await page.evaluate(() => turnPick().metric) === 'squats');
  await page.evaluate(() => { demoClose(); DEMO.turned = false; DEMO.c = 0; demoOpen(demoPosts(0)[0].id); [1, 2, 3, 4, 5].forEach(n => DEMO.viewed.add(n)); demoStep(1); });
  check('  and pushups for the pushups crew', await page.evaluate(() => DV.mode === 'turn' && turnPick().metric === 'pushups')
    && /Like the Morning Grind crew/.test(await page.innerText('#dview')));
});

// A practice kept on the phone, put there the way practiceTaken puts one.
const keepPractice = (page, metric, amount, day) => page.evaluate(async ([metric, amount, day]) => {
  const c = Object.assign(document.createElement('canvas'), { width: 120, height: 150 });
  c.getContext('2d').fillRect(0, 0, 120, 150);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg'));
  await takeTx('readwrite', st => st.put({ metric, amount, day: day || today(), at: Date.now(), file: new File([b], 'take.jpg', { type: 'image/jpeg' }) }, 'practice'));
  await loadPractice();
}, [metric, amount, day]);
const practiceGone = page => page.evaluate(async () => !practice && !(await takeTx('readonly', st => st.get('practice'))));

// Signed up with a practice waiting: Start your crew says so, and leads with its goal.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await keepPractice(page, 'pushups', 5);
  await page.waitForTimeout(200);
  const txt = await page.innerText('#app');
  check('a saved practice is named on Find your crew', /Your 5 pushups are saved/.test(txt) && /They post as your first proof today, as soon as your crew is made\./.test(txt), txt.slice(0, 300));
  await page.locator('#app .way:has-text("Start a group")').click(); await page.waitForTimeout(300);
  check('  and Start a group opens on its goal', await page.locator('#dlg input[name=metric]').first().inputValue() === 'pushups');
  await page.evaluate(() => dlg());
  await keepPractice(page, 'minutes of plank', 1);
  await page.waitForTimeout(200);
  check('  in the singular for one', /Your 1 minute of plank is saved/.test(await page.innerText('#app')) && /It posts as your first proof/.test(await page.innerText('#app')));
  await page.locator('#app .way:has-text("Start a group")').click();
  await page.waitForTimeout(300);
  check('  and with no preset for it, New group starts on it', await page.locator('#dlg input[name=metric]').first().inputValue() === 'minutes of plank'
    && await page.locator('#dlg input[name=target]').first().inputValue() === '1');
});

// In a crew that does it, the practice goes up as the first proof, and is let go of.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  await keepPractice(page, 'pushups', 5);
  await page.waitForFunction(() => !practice && !practiceBusy, null, { timeout: 15000 }).catch(() => {});
  const sent = await page.evaluate(() => self.__posts.filter(p => p.metric === 'pushups' && p.amount === 5 && p.group_id === 1));
  check('a practice posts to a crew whose goal it is', sent.length === 1 && sent[0].day === await page.evaluate(() => today()), JSON.stringify(sent));
  check('  and the copy on the phone is deleted', await practiceGone(page));
  check('  with a word to say so', /Your 5 pushups are posted/.test(await page.innerText('#toast').catch(() => '')));
  check('  and the walkthrough knows it was done', await page.evaluate(() => localStorage['did:practice'] === '1'));
});

// In a crew that does something else, it is not posted, and the feed says why, once.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  await keepPractice(page, 'squats', 20);
  await page.waitForTimeout(600);
  check('a practice is not posted to a crew whose goal is something else', (await page.evaluate(() => self.__posts.length)) === 0 && await practiceGone(page));
  const txt = await page.innerText('#app');
  check('  and the feed says so', /Your practice was 20 squats, and your crew's goal is 50 pushups a day, so it wasn't posted\./.test(txt), txt.slice(0, 400));
  await page.locator('#app .pnote button').click();
  await page.waitForTimeout(200);
  check('    once', !/Your practice was/.test(await page.innerText('#app')));
});

// Yesterday's practice is nobody's proof today.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await keepPractice(page, 'pushups', 5, await page.evaluate(() => daysAgo(1)));
  await page.waitForTimeout(200);
  check('a practice from yesterday is let go of', await practiceGone(page) && !/are saved/.test(await page.innerText('#app')));
});

// The walkthrough leaves out what the example already showed, and only that.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  const run = async all => page.evaluate(async all => {
    endTour(); startTour(0, all);
    const seen = [];
    for (let n = 0; n < 8 && S.tour; n++) {
      await new Promise(r => setTimeout(r, n === 5 ? 700 : 150));
      const box = document.querySelector('.tour .tbox');
      if (!box) break;
      seen.push(`${box.querySelector('b').textContent}:${box.querySelectorAll('.dots i').length}`);
      box.querySelector('.next').click();
    }
    endTour(); dlg();
    return seen.join('|');
  }, all);
  const set = keys => page.evaluate(keys => { localStorage.removeItem('seen:lock'); localStorage.removeItem('did:practice'); keys.forEach(k => { localStorage[k] = '1'; }); }, keys);
  await set([]);
  check('with nothing seen first, the walkthrough is all six', await run(false) === "Your streak:6|Post proof:6|Your crew's proof:6|Add friends:6|Your crew:6|Your turn:6");
  await set(['seen:lock']);
  check('a locked post seen in the example leaves out "Your crew\'s proof"', await run(false) === 'Your streak:5|Post proof:5|Add friends:5|Your crew:5|Your turn:5');
  await set(['did:practice']);
  check('a practice posted leaves out "Post proof" and "Your turn"', await run(false) === "Your streak:4|Your crew's proof:4|Add friends:4|Your crew:4");
  await set(['seen:lock', 'did:practice']);
  check('  both leave the three that are always there', await run(false) === 'Your streak:3|Add friends:3|Your crew:3');
  await page.locator('#app .hdr button[aria-label="Help"]').first().click();
  await page.waitForTimeout(300);
  await page.locator('#dlg button:has-text("Watch the intro again")').click();
  await page.waitForTimeout(400);
  const replay = await page.evaluate(() => S.tour && S.tour.steps.length);
  check('Help\'s "Watch the intro again" is all six, whatever was seen', replay === 6, String(replay));
});

// An invite is its own arrival: the example never stands in front of it.
await withPage({ wheel: false }, async page => {
  await page.goto(`${base}/?local&demo#join-samSAM123456`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  const html = await page.innerHTML('#app');
  check('an invite link still opens on the invite, demo or not', /Sam invited you to Mornings/i.test(html) && !/class="demo"/.test(html), html.slice(0, 200));
});

// The page somebody lands on. It names who sent it, because a person is why anybody signs up.
await withPage({ wheel: false }, async page => {
  await page.goto(`${base}/?local#join-samSAM123456`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  const html = await page.innerHTML('#app');
  check('a link from somebody names them on the way in', /Sam invited you to Mornings/i.test(html), html.slice(0, 300));
  check('  with what the group does', />50 pushups a day</.test(html));
  check('  and says the friendship comes with it', /friends with Sam/.test(html));
  check('  and that the home screen comes after', /Then add Quota to your home screen/.test(html));
});

// Taking it in a browser. The install step comes after the account, not before: on iPhone the
// installed app cannot see what Safari stored, so by now it has to be on the server.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.evaluate(() => { S.invited = {name: 'Mornings', inviter: 'Sam', quotas: [], members: 2}; setPending('samSAM123456'); return takePendingJoin(); });
  await page.waitForTimeout(1000);
  check('joining through a person also makes you their friend', await page.evaluate(() => self.__friended === 'u2'));
  const html = await page.innerHTML('#app');
  check('  and a browser is then shown how to install', /You are in Mornings/.test(html) && /home screen/i.test(html), html.slice(0, 200));
  check('    naming the friendship it made', /friends with Sam/.test(html));
  await page.locator('button:has-text("Not now")').click();
  await page.waitForTimeout(400);
  check('    and gets out of the way when asked', !/Now put Quota on your home screen/.test(await page.innerHTML('#app')));
});

// Already installed: nothing to install, so straight into the group.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.evaluate(() => { window.matchMedia = q => ({ matches: /standalone/.test(q), addEventListener() {}, removeEventListener() {} });
    setPending('samSAM123456'); return takePendingJoin(); });
  await page.waitForTimeout(1000);
  check('inside the installed app the install step is skipped', !/Now put Quota on your home screen/.test(await page.innerHTML('#app')));
});

// A brand-new person's first group goes straight to asking who else is in it.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.locator('#app .way:has-text("Start a group")').click();
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Mornings');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => /Invite your crew/.test(document.querySelector('#dlg').innerHTML), null, { timeout: 8000 }).catch(() => {});
  const d = await page.locator('#dlg').innerHTML();
  check('a first group goes straight to inviting somebody', /Invite your crew/.test(d), d.slice(0, 200));
  check('  and it can be put off, by posting first', /Post first, invite later/.test(d));
  await page.locator('#dlg button:has-text("Post first, invite later")').click();
  await page.waitForTimeout(400);
  check('    which opens the camera for that group', await page.evaluate(() => $('#cam').open && CAM.for === 'post' && postFor === S.groups[0].id));
  await page.evaluate(() => camClose());
});

// The walkthrough comes once, right after the first group, when the invite sheet goes.
await withPage({ ...NO_WHEEL, noGroup: true }, async page => {
  await settle(page);
  await page.locator('#app .way:has-text("Start a group")').click();
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Mornings');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => /Invite your crew/.test(document.querySelector('#dlg').innerHTML), null, { timeout: 8000 }).catch(() => {});
  check('the walkthrough waits for the invite sheet', await page.locator('.tour').count() === 0);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.tour .tbox', { timeout: 3000 }).catch(() => {});
  const box = await page.locator('.tour .tbox').innerText().catch(() => '');
  check('a new account that makes its first group sees step 1', /Your streak/.test(box) && /Today's goal fills up right here/.test(box), box);
  await page.waitForTimeout(100);
  const ring = await page.evaluate(() => { const r = document.querySelector('.tour .ring').getBoundingClientRect(), t = document.querySelector('.hdr .big').getBoundingClientRect();
    return Math.abs(r.top - t.top) < 12 && Math.abs(r.width - t.width) < 16; });
  check('  with the ring round the streak', ring);
  check('  and the page underneath not dimmed', await page.evaluate(() => getComputedStyle(document.querySelector('.tour')).backgroundColor === 'rgba(0, 0, 0, 0)'));
  await page.locator('.tour .next').click();
  await page.waitForTimeout(200);
  check('  Next goes on to Post proof', /Post proof/.test(await page.locator('.tour .tbox').innerText()));
  await page.locator('.tour .skip').click();
  await page.waitForTimeout(200);
  check('  Skip ends it', await page.locator('.tour').count() === 0);
  check('  and marks it done', await page.evaluate(() => localStorage['tour:u1'] === '1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await page.evaluate(() => { S.tourDue = S.groups[0] && S.groups[0].id; maybeTour(); });
  check('    and it does not come back after a reload', await page.locator('.tour').count() === 0);
});

// All six steps, the last one standing over the proof sheet and leaving it open. Sam has
// posted today and you have not, so there is a locked post to point at and a day to do.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  await page.evaluate(() => startTour());
  const seen = [];
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(i === 5 ? 700 : 250);
    seen.push(await page.locator('.tour:not([hidden]) .tbox b').first().innerText().catch(() => ''));
    if (i < 5) await page.locator('.tour .next').click().catch(() => {});
  }
  check('the walkthrough goes through all six steps', seen.join('|') === "Your streak|Post proof|Your crew's proof|Add friends|Your crew|Your turn", seen.join('|'));
  check('  the last one inside the sheet, so it is drawn over it', await page.evaluate(() => !!document.querySelector('#dlg .tour')));
  check('  with no Skip', await page.locator('.tour .skip').count() === 0);
  await page.locator('.tour .next').click();
  await page.waitForTimeout(200);
  check("  and Let's go leaves the proof sheet open", await page.locator('.tour').count() === 0 && /Post proof/.test(await page.locator('#dlg[open]').innerHTML().catch(() => '')));
});

// Back, and the box always whole: at an iPhone SE's height and a 15 Pro Max's, with their
// status bar and home indicator stood in for (a desktop browser has no safe areas of its own).
for (const [label, vp, sat, sab] of [['SE', {width: 375, height: 667}, 20, 0], ['Pro Max', {width: 430, height: 932}, 59, 34]]) {
  await withPage({ ...NO_WHEEL, samToday: true }, async page => {
    await page.setViewportSize(vp);
    await page.addStyleTag({ content: `.tour .tsafe{padding:${sat}px 0 ${sab}px !important}` });
    await settle(page);
    await page.evaluate(() => startTour());
    const state = () => page.evaluate(() => { const t = S.tour; if (!t) return null; const box = t.lay.querySelector('.tbox'), r = box.getBoundingClientRect();
      const bar = $('#bar').getBoundingClientRect();
      return {title: box.querySelector('b').textContent, top: r.top, bottom: r.bottom, h: innerHeight, bar: bar.top, back: !!box.querySelector('.tback'),
        tab: S.tab, open: S.open, sheet: $('#dlg').open, layers: document.querySelectorAll('.tour').length, rings: document.querySelectorAll('.tour .ring').length,
        inBody: t.lay.parentNode === document.body}; });
    const whole = x => x && x.top >= sat + 12 - 0.5 && x.bottom <= x.h - sab - 12 + 0.5 && (x.title === 'Post proof' || x.sheet || x.bottom <= x.bar - 8 + 0.5);
    const seen = [];
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(i === 5 ? 900 : 350);
      const x = await state();
      seen.push(x);
      check(`${label}: "${x && x.title}" is whole, below the status bar and clear of the bottom`, whole(x), JSON.stringify(x));
      if (i < 5) await page.locator('.tour .next').click().catch(() => {});
    }
    check(`${label}:   no Back on the first step, Back on every one after`, !seen[0].back && seen.slice(1).every(x => x.back), seen.map(x => x.back).join());
    // Back out of the sheet: it closes, and the walkthrough is on the step before, outside it.
    await page.locator('.tour .tback').click();
    await page.waitForTimeout(700);
    let x = await state();
    check(`${label}:   Back from Your turn shuts the sheet and goes back to Your crew`, x && x.title === 'Your crew' && !x.sheet && x.inBody && x.open && x.layers === 1, JSON.stringify(x));
    check(`${label}:     still whole`, whole(x), JSON.stringify(x));
    await page.locator('.tour .tback').click();
    await page.waitForTimeout(500);
    x = await state();
    check(`${label}:   Back from Your crew goes back to the Friends tab`, x && x.title === 'Add friends' && x.tab === 'friends' && !x.open, JSON.stringify(x));
    await page.locator('.tour .tback').click();
    await page.waitForTimeout(500);
    x = await state();
    check(`${label}:   Back from Add friends goes back to the feed, to the post`, x && x.title === "Your crew's proof" && x.tab === 'feed' && whole(x), JSON.stringify(x));
    await page.locator('.tour .tback').click();
    await page.locator('.tour .tback').click();
    await page.waitForTimeout(400);
    x = await state();
    check(`${label}:   and all the way to the start, with no Back there`, x && x.title === 'Your streak' && !x.back && x.layers === 1 && x.rings === 1, JSON.stringify(x));
    // Forward again to the end: the sheet comes back up with the step inside it.
    for (let i = 0; i < 5; i++) { await page.locator('.tour .next').click().catch(() => {}); await page.waitForTimeout(i === 4 ? 900 : 300); }
    x = await state();
    check(`${label}:   Next all the way again opens the sheet with the step in it`, x && x.title === 'Your turn' && x.sheet
      && await page.evaluate(() => !!document.querySelector('#dlg .tour') && document.querySelectorAll('.tour').length === 1), JSON.stringify(x));
    await page.locator('.tour .next').click();
    await page.waitForTimeout(200);
    check(`${label}:   and nothing of it is left behind at the end`, await page.locator('.tour').count() === 0 && !(await page.evaluate(() => S.tour)));
  });
}

// Once v55 is run, the account says whether the walkthrough is owed, not the phone. An
// account that has never seen it and is in a group gets it on load, with no invite sheet
// having closed: the installed app, opened after joining from a link in Safari.
await withPage({ ...NO_WHEEL, samToday: true, tourSeen: null }, async page => {
  await settle(page);
  await page.waitForSelector('.tour .tbox', { timeout: 3000 }).catch(() => {});
  check('an account that has never seen the walkthrough gets it on load', /Your streak/.test(await page.locator('.tour .tbox').innerText().catch(() => '')));
  const wrote = await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && 'tour_seen_at' in e));
  check('  and starting it marks the account', wrote.length === 1 && !isNaN(Date.parse(wrote[0].tour_seen_at)), JSON.stringify(wrote));
  check('    and the phone too, so it cannot start twice before that lands', await page.evaluate(() => localStorage['tour:u1'] === '1'));
});

// Seen on the account: never again, on a phone that has never heard of it.
await withPage({ ...NO_WHEEL, samToday: true, tourSeen: '2026-11-01T12:00:00Z' }, async page => {
  await settle(page);
  await page.evaluate(() => { localStorage.clear(); S.tourDue = S.groups[0].id; render(); maybeTour(); });
  await page.waitForTimeout(300);
  check('an account that has seen the walkthrough never gets it again, whatever the phone holds', await page.locator('.tour').count() === 0);
});

// A brand-new account on v55 still waits for the invite sheet after its first group.
await withPage({ ...NO_WHEEL, noGroup: true, tourSeen: null }, async page => {
  await settle(page);
  check('  an account with no group is not shown it', await page.locator('.tour').count() === 0);
  await page.locator('#app .way:has-text("Start a group")').click();
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Mornings');
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => /Invite your crew/.test(document.querySelector('#dlg').innerHTML), null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('  and a first group still goes to the invite sheet before it', await page.locator('.tour').count() === 0
    && /Invite your crew/.test(await page.locator('#dlg').innerHTML()));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.tour .tbox', { timeout: 3000 }).catch(() => {});
  check('    which it follows once that is closed', /Your streak/.test(await page.locator('.tour .tbox').innerText().catch(() => '')));
});

// Before v55 is run the row has no such column, and only a first group on this phone
// counts: somebody already in a group is not shown it just for opening the app.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  await page.waitForTimeout(300);
  check('without v55 an account already in a group is not shown it on load', await page.locator('.tour').count() === 0);
  const wrote = await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && 'tour_seen_at' in e));
  await page.evaluate(() => startTour());
  await page.waitForTimeout(200);
  check('  and starting it writes nothing to a column that is not there', await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && 'tour_seen_at' in e).length) === wrote.length);
});

// Help, from every screen once you are in.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const has = () => page.locator('#app .hdr button[aria-label="Help"]').count();
  const on = [];
  if (await has()) on.push('feed');
  for (const t of ['groups', 'friends', 'profile']) { await page.evaluate(t => go(t), t); await page.waitForTimeout(150); if (await has()) on.push(t); }
  await page.evaluate(() => openGroup(S.groups[0].id));
  await page.waitForTimeout(400);
  if (await has()) on.push('group');
  check('the help button is on Feed, Groups, Friends, Profile and a group page', on.join() === 'feed,groups,friends,profile,group', on.join());
  await page.locator('#app .hdr button[aria-label="Help"]').click();
  await page.waitForTimeout(300);
  const d = await page.locator('#dlg').innerText();
  check('  it opens the Help sheet', /^Help/m.test(d) && /How Quota works/.test(d) && /Watch the intro again/.test(d) && /FAQ/.test(d) && /Contact us/.test(d) && /Community guidelines/.test(d), d.slice(0, 300));
  await page.locator('#dlg button:has-text("How Quota works")').click();
  await page.waitForTimeout(300);
  const b = await page.locator('#dlg').innerText();
  check('  and How Quota works opens from there', /How Quota works/.test(b) && /One pass a month covers a miss/.test(b) && /Spin for a bonus challenge on spin day/.test(b), b.slice(0, 300));
});

// Proof can be a picture as well as a clip — both come off the camera.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await openForm(page);
  await page.waitForTimeout(300);
  check('the form has no way to choose a file', await page.locator('#dlg input[type=file]').count() === 0,
    'a file input is still on the proof form');
  check('  Photo is its own button', await page.locator('#dlg button:has-text("Photo")').count() === 1);
  await page.evaluate(() => phoneCam('post', true));
  check('  and the phone\'s camera, where it is used, asks for a picture rather than a clip',
    await page.locator('#camin').getAttribute('accept') === 'image/*',
    await page.locator('#camin').getAttribute('accept'));
  check('  from a camera rather than the roll',
    await page.locator('#camin').getAttribute('capture') === 'user');
});

// ---- the days a group actually expects anything
// A group that only runs on certain days should not treat the other days as missed. The
// streak steps over them; it neither counts them nor breaks on them.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(() => {
    const g = S.groups[0], u = 'u1';
    const day = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA');
    const dow = n => new Date(`${day(n)}T00:00`).getDay();
    // Hit the quota today and four days back, and miss the three days in between.
    S.totals = [0, 4].map(n => ({g: g.id, u, d: day(n), m: 'pushups', n: 50}));
    S.posts = [];
    const everyday = streak(g, u);
    // Now say the group only expects those two days of the week.
    g.active_days = [dow(0), dow(4)];
    return {everyday, rest: streak(g, u), days: g.active_days,
      onToday: onDay(g, day(0)), onGap: onDay(g, day(1))};
  });
  check('missing days in between breaks a streak when every day counts', r.everyday === 1, JSON.stringify(r));
  check('  but not when those days were never expected', r.rest === 2, JSON.stringify(r));
  check('  and a day the group does not run on is known to be one', r.onToday && !r.onGap, JSON.stringify(r));
});

// The completion rate is out of the days there was something to do, not out of thirty.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(() => {
    const g = S.groups[0], u = 'u1';
    const day = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA');
    S.totals = [{g: g.id, u, d: day(1), m: 'pushups', n: 50}];
    const all = rate(g, u);
    g.active_days = [new Date(`${day(1)}T00:00`).getDay()];
    return {all, one: rate(g, u)};
  });
  check('a rate is out of every day when every day counts', r.all && r.all.of === 30, JSON.stringify(r));
  // One weekday comes round four or five times in thirty days, and only those were ever
  // a chance to hit the quota.
  check('  and out of the days that counted when only some do',
    r.one && r.one.of >= 4 && r.one.of <= 5 && r.one.pct > r.all.pct, JSON.stringify(r));
});

// And the group says so rather than showing everyone as behind.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  // Set after the load, not before: go() reloads, and the stub has no such column.
  await page.evaluate(() => { S.tab = 'groups'; S.open = null;
    S.groups[0].active_days = [(new Date().getDay() + 3) % 7];   // never today
    render();
  });
  await page.waitForTimeout(200);
  const txt = await page.innerText('#app');
  check('a group not running today says it is a rest day', /rest day/i.test(txt), txt.slice(0, 300));
});

// Picking the days is a row of taps, and leaving it alone means every day.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => groupDlg());
  await page.waitForTimeout(200);
  check('a new group does not ask about days unless you want it to',
    await page.locator('#gdays').isHidden() && await page.locator('#dlg input[name=sched][value=daily]').isChecked());
  await page.locator('#dlg .stile:has(input[value=days])').click();
  await page.waitForTimeout(150);
  check('  asking brings up all seven', await page.locator('#gdays').isVisible()
    && await page.locator('#gdays input[name=day]').count() === 7);
  check('  with all of them on to begin with',
    await page.locator('#gdays input[name=day]:checked').count() === 7);
});

// ---- finding somebody to add
// Typing a username blind meant a letter out of place looked exactly like an account that
// was not there, which with more than a handful of people is most of the time.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => go('friends'));
  await page.waitForTimeout(200);
  check('the friends tab searches rather than asking you to spell it',
    await page.locator('#fq').count() === 1 && await page.locator('#fq').getAttribute('placeholder') !== null);

  await page.locator('#fq').fill('s');
  await page.waitForTimeout(700);
  check('  people come up from the first letter', /Sam/.test(await page.locator('#fsr').innerText()),
    await page.locator('#fsr').innerText());

  await page.locator('#fq').fill('sam');
  await page.waitForTimeout(700);
  const txt = await page.locator('#fsr').innerText();
  check('  a name people actually have brings them up', /Sam Gamgee/.test(txt) && /@samwise/.test(txt), txt);
  check('    by display name as well as username', /Sam\b/.test(txt) && /@sam\b/.test(txt), txt);
  check('    with both names shown, not one', /@/.test(txt) && /Sam/.test(txt), txt);

  await page.locator('#fq').fill('zzzznobody');
  await page.waitForTimeout(700);
  check('  and a name nobody has says so instead of letting you invite it',
    /Nobody goes by that/.test(await page.locator('#fsr').innerText())
    && await page.locator('#fsr button').count() === 0,
    await page.locator('#fsr').innerText());

  await page.locator('#fq').fill('rosie');
  await page.waitForTimeout(700);
  check('  somebody new can be added', await page.locator('#fsr button:has-text("Add")').count() === 1);
  await page.locator('#fsr button:has-text("Add")').click();
  await page.waitForTimeout(600);
  const sent = await page.evaluate(() => self.__invited);
  check('    and the request goes to them by id, not by a typed name', sent && sent.to_user === 'u4', JSON.stringify(sent));
});

// The list says where you already stand with somebody, so nothing is asked twice.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => go('friends'));
  await page.locator('#fq').fill('ari');
  await page.waitForTimeout(700);
  check('you cannot add yourself', /You/.test(await page.locator('#fsr').innerText())
    && await page.locator('#fsr button:has-text("Add")').count() === 0, await page.locator('#fsr').innerText());
});

// Friends in common: who comes first, what each row says, and a profile to look at before
// adding. Sam is your friend; Sam Gamgee and Rosie both know Sam.
const MUT = { ...NO_WHEEL, friends: true, mutuals: { u3: ['u2'], u4: ['u2'] } };
await withPage(MUT, async page => {
  await settle(page);
  await page.evaluate(() => go('friends'));
  await page.locator('#fq').fill('sa');
  await page.waitForTimeout(900);
  const order = await page.locator('#fsr .prow b').evaluateAll(xs => xs.map(x => x.textContent));
  check('somebody you have friends in common with comes above a name just as close', order[0] === 'Sam Gamgee' && order.includes('Sam'), JSON.stringify(order));
  const line = await page.locator('#fsr .prow').first().locator('.mutual').innerText().catch(() => '');
  check('  and says who, with their face', /Sam is a mutual friend/.test(line)
    && await page.locator('#fsr .prow').first().locator('.mutual .faces .av').count() === 1, line);
  await page.locator('#fq').fill('sam');
  await page.waitForTimeout(900);
  const exact = await page.locator('#fsr .prow b').evaluateAll(xs => xs.map(x => x.textContent));
  check('  but exactly what you typed still comes first', exact[0] === 'Sam', JSON.stringify(exact));

  // Tapping a row opens their profile, to look before adding.
  await page.locator('#fq').fill('rosie');
  await page.waitForTimeout(900);
  await page.locator('#fsr .pgo').first().click();
  await page.waitForTimeout(500);
  check('tapping somebody in the results opens their profile', await page.evaluate(() => S.who === 'u4'));
  const pm = await page.locator('.pmut').innerText().catch(() => '');
  check('  which says which of your friends they know', /Friends with Sam/.test(pm), pm);
  check('  and can add them from there', await page.locator('.pfriend button:has-text("Add friend")').count() === 1);
  await page.locator('.pmut').click();
  await page.waitForTimeout(300);
  const dl = await page.locator('#dlg').innerText();
  check('  tapping who you have in common lists them', /Mutual friends/.test(dl) && /Sam/.test(dl) && /both friends with 1 person/.test(dl), dl);
  await page.evaluate(() => dlg());
  await page.locator('.pfriend button:has-text("Add friend")').click();
  await page.waitForTimeout(800);
  check('  adding from the profile sends the request', await page.evaluate(() => self.__invited && self.__invited.to_user === 'u4'));
});

// Before v54 is run, search and chat work as they did, with no faces and no "Seen".
await withPage({ ...MUT, noV54: true }, async page => {
  await settle(page);
  await page.evaluate(() => go('friends'));
  await page.locator('#fq').fill('sa');
  await page.waitForTimeout(900);
  check('without the new SQL, search still works, just without friends in common',
    await page.locator('#fsr .prow').count() >= 2 && await page.locator('#fsr .mutual').count() === 0);
});

// "Seen": under your last message once they have read it, and gone once they answer.
const SEEN_AT = new Date(Date.now() + 60e3).toISOString();
await withPage({ ...NO_WHEEL, friends: true, chatSeen: { 'u:u2': [{ user_id: 'u2', seen_at: SEEN_AT }] } }, async page => {
  await settle(page);
  await page.evaluate(async () => {
    self.__msgs.push({ id: 801, a: 'u1', b: 'u2', group_id: null, user_id: 'u1', body: 'did my 50', created_at: new Date(Date.now() - 60e3).toISOString() });
    await load();
    openChat(uKey('u2'));
  });
  await page.waitForTimeout(800);
  const seen = await page.locator('#msgs .cseen').innerText().catch(() => '');
  check('a message they have read says Seen under it', seen === 'Seen', seen);
  check('  right under that message', await page.evaluate(() => document.querySelector('#msgs .cseen').previousElementSibling.dataset.msg === '801'));
  await page.evaluate(async () => {
    self.__msgs.push({ id: 802, a: 'u1', b: 'u2', group_id: null, user_id: 'u2', body: 'nice', created_at: new Date().toISOString() });
    await load(); render();
  });
  await page.waitForTimeout(400);
  check('  and once they answer it goes, the answer says it', await page.locator('#msgs .cseen').count() === 0);
});
await withPage({ ...NO_WHEEL, friends: true, chatSeen: { 'u:u2': [{ user_id: 'u2', seen_at: new Date(Date.now() - 3600e3).toISOString() }] } }, async page => {
  await settle(page);
  await page.evaluate(async () => {
    self.__msgs.push({ id: 803, a: 'u1', b: 'u2', group_id: null, user_id: 'u1', body: 'you up?', created_at: new Date(Date.now() - 60e3).toISOString() });
    await load(); openChat(uKey('u2'));
  });
  await page.waitForTimeout(800);
  check('a message they have not read yet says nothing', await page.locator('#msgs .cseen').count() === 0);
});

// In a group: who has seen it, by face, and everyone on a tap; the setting turns it off.
await withPage({ ...NO_WHEEL, chatSeen: { 'g:1': [{ user_id: 'u2', seen_at: SEEN_AT }] } }, async page => {
  await settle(page);
  await page.evaluate(async () => {
    self.__msgs.push({ id: 811, group_id: 1, a: null, b: null, user_id: 'u1', body: 'who is up', created_at: new Date(Date.now() - 60e3).toISOString() });
    await load(); openChat('g:1');
  });
  await page.waitForTimeout(800);
  const by = await page.locator('#msgs .cseen').innerText().catch(() => '');
  check('in a group your message says who has seen it', /Seen by/.test(by) && await page.locator('#msgs .cseen .faces .av').count() === 1, by);
  await page.locator('#msgs .cseen').click();
  await page.waitForTimeout(300);
  const dl = await page.locator('#dlg').innerText();
  check('  and tapping it lists them', /Seen by/.test(dl) && /Sam/.test(dl), dl);
  await page.evaluate(() => { dlg(); closeChat(); closeChat(); openSettings(); });
  await page.waitForTimeout(400);
  const row = page.locator('#app .li:has-text("Seen")');
  check('Settings has a switch for Seen, on to start with', await row.count() === 1 && /can see when you/.test(await row.innerText()));
  await row.click();
  await page.waitForTimeout(400);
  check('  turning it off saves', await page.evaluate(() => self.__hideSeen === true && me().hide_seen === true));
  check('    and says you no longer see anyone else\'s either', /can't see when they've read yours/.test(await row.innerText()), await row.innerText());
  await page.evaluate(() => { closeSettings(); openChat('g:1'); });
  await page.waitForTimeout(600);
  check('    and your own chats stop showing who has seen what', await page.locator('#msgs .cseen').count() === 0);
});

// A post says who by both names, the way every app that has usernames does.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const top = await page.locator('.post .head').first().innerText();
  check('a post carries the name and the username', /Ari/.test(top) && /@ari/.test(top), top);
});

// ---- an app, not a page in a browser
// Tapping a field used to zoom the whole screen in and never zoom back out. It was never
// a gesture: iOS zooms into any focused field under 16px, and the comment box was 14.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const small = await page.evaluate(() => {
    document.querySelectorAll('form').forEach(f => {});
    return [...document.querySelectorAll('input,select,textarea')]
      .filter(el => el.type !== 'hidden' && parseFloat(getComputedStyle(el).fontSize) < 16)
      .map(el => `${el.tagName.toLowerCase()}[name=${el.name || '?'}] ${getComputedStyle(el).fontSize}`);
  });
  check('no field is small enough to make iOS zoom into it', small.length === 0, small.join(', '));

  // And the ones that only exist inside the post sheet.
  await openForm(page);
  await page.waitForTimeout(300);
  const dlgSmall = await page.evaluate(() => [...document.querySelectorAll('#dlg input,#dlg select,#dlg textarea')]
    .filter(el => el.type !== 'hidden' && parseFloat(getComputedStyle(el).fontSize) < 16)
    .map(el => `${el.name || el.type} ${getComputedStyle(el).fontSize}`));
  check('  including the ones inside the post sheet', dlgSmall.length === 0, dlgSmall.join(', '));
});

await withPage(SIGNED_IN, async page => {
  await settle(page);
  const vp = await page.getAttribute('meta[name=viewport]', 'content');
  check('the page asks not to be scaled', /user-scalable=no/.test(vp) && /maximum-scale=1/.test(vp), vp);
  check('  and double tap does not zoom either',
    await page.evaluate(() => getComputedStyle(document.body).touchAction) === 'manipulation');
  check('  with no rubber band to pull on',
    await page.evaluate(() => getComputedStyle(document.body).overscrollBehaviorY) === 'none');
  check('  and no long-press callout', await page.evaluate(() => {
    const c = getComputedStyle(document.body);
    return (c.webkitUserSelect || c.userSelect) === 'none';
  }));
  check('  but a field can still be selected in', await page.evaluate(() => {
    const i = document.createElement('input'); document.body.append(i);
    const c = getComputedStyle(i), ok = (c.webkitUserSelect || c.userSelect) === 'text';
    i.remove(); return ok;
  }));
  // Safari's own pinch arrives as a gesture event, and a second finger as a touchmove.
  check('  a pinch is turned down', await page.evaluate(() => {
    const e = new Event('gesturestart', {cancelable: true, bubbles: true});
    dispatchEvent(e);
    return e.defaultPrevented;
  }));
  check('  and so is a two-finger drag', await page.evaluate(() => {
    const t = {clientX: 0, clientY: 0};
    const ev = new Event('touchmove', {cancelable: true, bubbles: true});
    Object.defineProperty(ev, 'touches', {value: [t, t]});
    dispatchEvent(ev);
    return ev.defaultPrevented;
  }));
  check('  while one finger scrolls as normal', await page.evaluate(() => {
    const ev = new Event('touchmove', {cancelable: true, bubbles: true});
    Object.defineProperty(ev, 'touches', {value: [{}]});
    dispatchEvent(ev);
    return !ev.defaultPrevented;
  }));
});

// The tab bar is fixed to the layout viewport, which during a URL-bar collapse or with a
// keyboard up is not what is on screen. That difference is the bar wandering off.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const set = (height, offsetTop) => page.evaluate(([h, o]) => {
    Object.defineProperty(self, 'visualViewport', {configurable: true, value: {height: h, offsetTop: o, addEventListener() {}}});
    fitBar();
    const root = document.documentElement;
    return {vvb: root.style.getPropertyValue('--vvb'), keys: root.classList.contains('keys'), inner: innerHeight};
  }, [height, offsetTop]);

  const full = await page.evaluate(() => innerHeight);
  let r = await set(full, 0);
  check('with nothing in the way the bar sits where it always did', r.vvb === '0px' && !r.keys, JSON.stringify(r));

  const barBottom = () => page.evaluate(() => parseFloat(getComputedStyle($('#bar')).bottom));
  const at0 = await barBottom();
  r = await set(full - 60, 0);             // a collapsing URL bar: a sliver
  check('  a shrinking toolbar moves it by exactly that much', r.vvb === '60px' && !r.keys, JSON.stringify(r));
  const at60 = await barBottom();
  check('    and the bar is what moves, not just the number',
    Math.round(at60 - at0) === 60, `${at0} -> ${at60}`);

  r = await set(full - Math.round(full * 0.45), 0);   // a keyboard: a large bite
  check('  and a keyboard puts it away rather than parking it on top', r.keys, JSON.stringify(r));
  check('    which is what actually hides it',
    await page.evaluate(() => getComputedStyle($('#bar')).display) === 'none');

  r = await set(full, 0);
  check('  and it comes back when the keyboard goes', !r.keys && r.vvb === '0px', JSON.stringify(r));
  check('    visible again', await page.evaluate(() => getComputedStyle($('#bar')).display) !== 'none');

  // Halfway through the keyboard sliding in, the gap is a plausible toolbar. Following it
  // there is the bar riding up the screen before it disappears.
  r = await set(full - 140, 0);
  check('  a gap caught mid-animation never lifts it', r.vvb === '0px' && r.keys, JSON.stringify(r));
});

// The keyboard is known the moment a field is tapped, which is before the viewport has
// moved at all. That is what stops the bar travelling on the way out.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const shown = () => page.evaluate(() => getComputedStyle($('#bar')).display !== 'none');
  check('the bar is there to begin with', await shown());

  // Comments moved into a sheet of their own, so the search box is the plain text field
  // still sitting on a page behind the bar.
  await page.evaluate(() => go('friends'));
  await page.waitForTimeout(200);
  await page.locator('#fq').focus();
  await page.waitForTimeout(150);
  check('  tapping a text field puts it away at once', !await shown());
  check('    with no viewport change needed', await page.evaluate(() => innerHeight === visualViewport.height));
  check('    and without lifting it first',
    await page.evaluate(() => document.documentElement.style.getPropertyValue('--vvb')) === '0px');

  await page.locator('#fq').blur();
  await page.waitForTimeout(200);
  check('  and gives it back when you are done', await shown());

  // A range or a button is not a keyboard.
  await page.evaluate(() => {
    const r = document.createElement('input'); r.type = 'range'; r.id = 'probe';
    document.body.append(r); r.focus();
  });
  await page.waitForTimeout(150);
  check('  a control that summons no keyboard leaves it alone', await shown());
  await page.evaluate(() => $('#probe').remove());
});

// The library can end a session without the app asking. The screen has to follow.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  check('starts signed in', await page.isVisible('#bar'));
  await page.evaluate(() => self.__authCb('SIGNED_OUT', null));
  await page.waitForTimeout(200);
  check('  a sign-out from the library returns to the welcome screen',
    await page.isHidden('#bar') && (await page.innerHTML('#app')).includes('auth'));
});

// ---- what the app stores ask for: report, block, take down, delete the account
// Somebody else's post has the same ⋯ as your own, with different things in it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const more = page.locator('.post[data-post="100"] .more');
  check("somebody else's post has a ⋯ too", await more.count() === 1);
  await more.click(); await page.waitForTimeout(150);
  check('  which offers to report it', await page.locator('#dlg button:text-is("Report")').count() === 1);
  check('  and to block whoever posted it', await page.locator('#dlg button:has-text("Block @sam")').count() === 1);
  check("  and, to whoever made the group, to take it out", await page.locator('#dlg button:has-text("Remove from Mornings")').count() === 1);
  await page.locator('#dlg button:text-is("Report")').click(); await page.waitForTimeout(150);
  check('reporting asks for a reason from a list', await page.locator('#dlg input[name=reason]').count() === 8);
  await page.locator('#dlg input[value=harassment]').check();
  await page.locator('#dlg [name=details]').fill('keeps doing this');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  const r = await page.evaluate(() => self.__reports);
  check('  and sends what, who, why, and what was on screen', r.length === 1 && r[0].what === 'post' && r[0].thing_id === 100
    && r[0].user_id === 'u2' && r[0].reason === 'harassment' && r[0].details === 'keeps doing this'
    && r[0].media_path === 's0.mp4' && r[0].group_id === 1, JSON.stringify(r));
  check('  then says it was sent and offers to block', /Report sent/.test(await page.innerText('#dlg'))
    && await page.locator('#dlg button:has-text("Block @sam")').count() === 1);
});

// A profile, a comment and a story can all be reported, and a profile blocked.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => openWho('u2')); await page.waitForTimeout(400);
  check("somebody's profile has Report and Block on it", await page.locator('#app button:has-text("Report")').count() >= 1
    && await page.locator('#app button:has-text("Block")').count() >= 1);
  await page.locator('#app button:has-text("Report")').first().click(); await page.waitForTimeout(150);
  check('  and reporting a person names them', /Report @sam/.test(await page.innerText('#dlg')));
  await page.locator('#dlg input[value=fake]').check();
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  const r = await page.evaluate(() => self.__reports);
  check('  and goes in with no thing attached', r.length === 1 && r[0].what === 'user' && r[0].thing_id === null && r[0].user_id === 'u2', JSON.stringify(r));
  await page.evaluate(() => { dlg(); S.stories = [{id: 61, u: 'u2', kind: 'text', body: 'hello', style: {}, ts: Date.now()}]; openStory('u2'); });
  await page.waitForTimeout(300);
  await page.locator('#story .who .bin').click(); await page.waitForTimeout(150);
  check("somebody else's story has a ⋯ with Report on it", await page.locator('#dlg button:text-is("Report")').count() === 1);
});

// Blocking takes somebody off the screen at once, and keeps them off it.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const sams = () => page.locator('.post[data-post="100"], .post[data-post="101"], .post[data-post="102"]').count();
  const before = await sams();
  await page.evaluate(() => blockAsk('u2')); await page.waitForTimeout(150);
  await page.locator('#dlg button.primary:has-text("Block")').click(); await page.waitForTimeout(400);
  check('blocking somebody takes their posts off the screen at once', before === 3 && await sams() === 0, `${before} before`);
  check('  and writes the block down', (await page.evaluate(() => self.__blocks)).some(b => b.user_id === 'u2'));
  await page.evaluate(() => load()); await settle(page);
  check('  and they stay gone after the next load', await sams() === 0);
  await page.evaluate(() => { openSettings(); }); await page.waitForTimeout(400);
  check('  and Settings says one person is blocked', /Blocked\s*1 person/.test(await page.innerText('#app')));
  await page.evaluate(() => blockedDlg()); await page.waitForTimeout(150);
  check('    and lists them', /Sam/.test(await page.innerText('#dlg')));
  await page.locator('#dlg button:has-text("Unblock")').click(); await page.waitForTimeout(100);
  await page.evaluate(() => { closeSettings(); }); await settle(page);
  check('  and unblocking brings them back', await sams() === 3);
});
await withPage({ ...SIGNED_IN, blocks: ['u2'] }, async page => {
  await settle(page);
  check('somebody blocked on an earlier visit is gone from the start',
    await page.locator('.post[data-post="100"]').count() === 0 && await page.evaluate(() => S.posts.every(p => p.userId !== 'u2')));
});

// Only whoever made the group can take somebody else's post out of it.
await withPage({ ...SIGNED_IN, groupBy: 'u2' }, async page => {
  await settle(page);
  await page.evaluate(() => postMenu(100)); await page.waitForTimeout(150);
  check("a member who did not make the group is not offered to take somebody's post down",
    await page.locator('#dlg button:has-text("Remove it")').count() === 0);
});
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { self.confirm = () => true; postMenu(100); }); await page.waitForTimeout(150);
  await page.locator('#dlg button:has-text("Remove from Mornings")').click(); await page.waitForTimeout(400);
  check("the group's maker takes the post and its file down", (await page.evaluate(() => self.__deletedPosts)).includes(100)
    && (await page.evaluate(() => self.__removed || [])).includes('s0.mp4'));
});

// Deleting the account, from Settings, behind typing the word.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  await page.evaluate(() => { localStorage.theme = 'dark'; openSettings(); }); await page.waitForTimeout(400);
  const txt = await page.innerText('#app');
  check('Settings has Support, the terms, and deleting the account', /Support/.test(txt) && /Terms of use/.test(txt) && /Delete account/.test(txt));
  await page.locator('#app button:has-text("Delete account")').click(); await page.waitForTimeout(150);
  await page.locator('#dlg input[name=sure]').fill('nope');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  check('  a wrong word deletes nothing', !(await page.evaluate(() => self.__rpcs)).includes('delete_account'));
  await page.locator('#dlg input[name=sure]').fill('Delete');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(800);
  const removed = await page.evaluate(() => self.__removed || []);
  check('  the right one removes every file first, including ones in groups since left',
    ['1/u1/p.mp4', '9/u1/left.mp4', 'u1/me.jpg'].every(x => removed.includes(x)), JSON.stringify(removed));
  check('  then deletes the account', (await page.evaluate(() => self.__rpcs)).includes('delete_account'));
  check('  having asked for the Apple connection to be revoked first',
    (await page.evaluate(() => (self.__invokes || []).filter(x => x.name === 'apple').map(x => x.body.action))).join() === 'revoke');
  check('  and leaves nothing on the phone and nobody signed in',
    await page.evaluate(() => !S.me && localStorage.getItem('theme') === null));
});
await withPage({ ...SIGNED_IN, deleteFails: true }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => deleteAccountDlg()); await page.waitForTimeout(150);
  await page.locator('#dlg input[name=sure]').fill('delete');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(600);
  check('a delete that fails says so in plain words and leaves you signed in',
    await page.evaluate(() => !!S.me) && alerts.some(a => /connection/i.test(a)) && !alerts.some(a => /network is down/.test(a)), alerts.join(' | '));
});

// ---- small fixes and wording (v215)
await withPage(NO_WHEEL, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  // A new password after the code: the code does not send a form that is not finished.
  const reset = await page.evaluate(() => { const f = document.createElement('form'); let sent = 0; f.onsubmit = e => { e.preventDefault(); sent++; };
    f.innerHTML = CODE + '<input name="password" required><button class="primary">Save</button>'; document.body.append(f);
    f.code.value = '654321'; f.code.dispatchEvent(new Event('input', {bubbles: true}));
    const on = document.activeElement === f.password; f.password.value = 'x'; const n = sent; f.remove(); return {on, n}; });
  check('a code with a password still to choose goes to the password, not off', reset.on && reset.n === 0, JSON.stringify(reset));
  await page.evaluate(() => go('friends')); await page.waitForTimeout(300);
  check('Friends no longer explains what a request is', !/They'll see your request/.test(await page.innerText('#app')));
  await page.evaluate(() => { S.msgs = []; openChats(); }); await page.waitForTimeout(400);
  check('the hint under Chats has the page\'s margin', await page.evaluate(() => { const p = [...document.querySelectorAll('#app p')].find(x => /To start a private one/.test(x.textContent));
    return getComputedStyle(p).paddingLeft === '18px' && getComputedStyle(p).paddingRight === '18px'; }));
  await page.evaluate(() => { closeChat(); supportDlg(); }); await page.waitForTimeout(200);
  check('the address in Support is the app\'s green', await page.evaluate(() => { const i = document.createElement('i'); i.style.color = 'var(--mkt)'; document.body.append(i);
    const want = getComputedStyle(i).color; i.remove(); return getComputedStyle(document.querySelector('#dlg p a')).color === want; }));
  await page.evaluate(() => { dlg(); }); await page.waitForTimeout(350);
  await page.evaluate(() => deleteAccountDlg()); await page.waitForTimeout(150);
  check('Delete everything is red, and still says everything that goes', await page.evaluate(() => getComputedStyle(document.querySelector('#dlg button.primary')).backgroundColor === 'rgb(209, 52, 79)'
    && /every post and clip, your stories, comments, messages, likes and friends, and your place in every group/.test($('#dlg').textContent) && /cannot be undone/.test($('#dlg').textContent)));
  const said = await page.evaluate(() => { dlg(); const m = me(); S.totals = [{g: 1, u: m.id, d: today(), m: 'pushups', n: 50}]; S.hist = [{id: 1, groupId: 1, userId: m.id, metric: 'pushups', amount: 50, day: today(), ts: 1}]; S.posts = []; return [statsView(), groupsView ? groupsView() : '']; });
  check('one day posted is a day, and the note about whose screen it is has gone', /<span>day posted<\/span>/.test(said[0]) && !/yours alone/.test(said[0]), said[0].slice(0, 300));
  check('only you done is "you\'re done"', !/you are done/.test(said[1]) && /you're done/.test(said[1]), said[1].replace(/<[^>]+>/g, ' ').slice(0, 300));
});

// The iPhone's keyboard: it goes over the screen, and a comment box moves by what it covers.
await withNative(NO_WHEEL, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const at = await page.evaluate(async () => {
    const wait = n => new Promise(r => setTimeout(r, n)), H = 336, out = {}, kb = up => { const e = new Event(up ? 'keyboardWillShow' : 'keyboardWillHide'); e.keyboardHeight = H; dispatchEvent(e); if (up) dispatchEvent(new Event('keyboardDidShow')); };
    const p = S.posts.find(x => !locked(x, me().id)); openPost(p.id); await wait(500);
    const one = $('#one'), box = one.querySelector('.cin'), low = () => Math.round(box.getBoundingClientRect().bottom);
    // Low on the screen: under where the keyboard will be.
    one.scrollTop = 0; out.start = low();
    box.querySelector('[name=body]').focus({preventScroll: true}); kb(true); await wait(60);
    out.low = low(); out.edge = innerHeight - H; kb(false); await wait(60);
    // High enough already: nothing moves at all.
    one.style.paddingBottom = '900px'; one.scrollTop = 0; one.scrollTop = low() - 300; await wait(30);
    const was = one.scrollTop; out.high = low(); kb(true); await wait(60); out.moved = one.scrollTop - was; kb(false);
    return out; });
  check('a comment box under the keyboard comes up to just clear it', at.start > at.edge && at.low <= at.edge - 6 && at.low >= at.edge - 12, JSON.stringify(at));
  check('  and one already clear of it does not move', at.high < at.edge && at.moved === 0, JSON.stringify(at));
});

// A new version of the terms asks everyone to agree again; the one they agreed to does not.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(() => [needsTerms({terms_accepted_at: 'x', terms_version: '2026-09-25'}),
    needsTerms({terms_accepted_at: 'x', terms_version: TERMS_VERSION}), needsTerms({}), needsTerms({terms_accepted_at: null}),
    /no tolerance for objectionable content/i.test(LEGAL.terms.body)]);
  check('terms agreed to in an older version are asked for again', r[0] && !r[1] && !r[2] && r[3], JSON.stringify(r));
  check('  and the terms say there is no tolerance for objectionable content', r[4]);
});

// Inside the native app. Capacitor is stood in for by an object with the same shape, so
// what the page asks of each plugin can be seen.
async function withNative(mode, body, platform = 'ios', perm = {}) {
  await withPage(null, async (page, alerts) => {
    await page.route(LIB, r => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    // Which of Apple and Google are switched on is Supabase's answer, so it is the test's.
    await page.route('**/auth/v1/settings', r => r.fulfill({ json: { external: (mode && mode.providers) || {} } }));
    await page.addInitScript(m => { self.__MODE = m; }, mode);
    await page.addInitScript(([pf, perm]) => {
      const N = self.__native = { calls: [], listeners: {} };
      const call = (pl, fn, ret) => (...a) => { N.calls.push(`${pl}.${fn}`); return new Promise(r => r(typeof ret === 'function' ? ret(...a) : ret)); };
      const listen = pl => (ev, cb) => { (N.listeners[`${pl}.${ev}`] ||= []).push(cb); return Promise.resolve({ remove() {} }); };
      N.fire = (k, v) => (N.listeners[k] || []).forEach(cb => cb(v));
      N.quota = [];
      const quota = fn => a => { N.quota.push({ fn, a: JSON.parse(JSON.stringify(a || {})) }); return Promise.resolve({ started: true }); };
      self.Capacitor = { isNativePlatform: () => true, getPlatform: () => pf, Plugins: {
        Haptics: { impact: call('Haptics', 'impact'), notification: call('Haptics', 'notification') },
        StatusBar: { setStyle: call('StatusBar', 'setStyle'), setBackgroundColor: call('StatusBar', 'setBackgroundColor') },
        App: { addListener: listen('App'), minimizeApp: call('App', 'minimizeApp') },
        Quota: { setWidget: quota('setWidget'), startCountdown: quota('startCountdown'), endCountdown: quota('endCountdown'),
          startToken: () => { N.quota.push({ fn: 'startToken' }); return Promise.resolve(N.startToken ? { token: N.startToken } : {}); }, allowStart: quota('allowStart'), forbidStart: quota('forbidStart'),
          addListener: listen('Quota'),
          // Apple's age range, only in a case that says what it answers: every other case is an
          // app built before checkAge, which the page has to treat as notRequired.
          ...(self.__MODE && 'ageStatus' in self.__MODE ? { checkAge: () => { N.quota.push({ fn: 'checkAge' });
            const a = self.__ages && self.__ages.length ? self.__ages.shift() : self.__MODE.ageStatus;
            return a === 'throw' ? Promise.reject(new Error('UNIMPLEMENTED')) : Promise.resolve({ status: a }); } } : {}) },
        ...(pf === 'ios' ? { Keyboard: { setStyle: call('Keyboard', 'setStyle'), addListener: listen('Keyboard') } } : {}),
        Camera: { checkPermissions: call('Camera', 'checkPermissions', () => ({ camera: perm.camera || 'granted', photos: 'granted' })),
          getPhoto: call('Camera', 'getPhoto', () => { throw new Error('User denied access to photos'); }) },
        Clipboard: { read: call('Clipboard', 'read', () => { if (!self.__clip) throw new Error('There is no data on the clipboard'); return { value: self.__clip, type: 'text/plain' }; }),
          write: call('Clipboard', 'write', a => { self.__clip = a.string; }) },
        // The phone's Apple and Google sheets. What comes back is the test's to say.
        SocialLogin: { initialize: call('SocialLogin', 'initialize', a => { N.socialInit = a; }),
          login: call('SocialLogin', 'login', a => { N.socialLogins = [...(N.socialLogins || []), a];
            if (self.__MODE && self.__MODE.socialError) throw new Error(self.__MODE.socialError);
            return { provider: a.provider, result: { idToken: 'header.payload.sig', authorizationCode: a.provider === 'apple' ? 'code123' : undefined,
              profile: (self.__MODE && self.__MODE.socialProfile) || {} } }; }) },
        PushNotifications: { addListener: listen('PushNotifications'),
          checkPermissions: call('PushNotifications', 'checkPermissions', { receive: 'prompt' }),
          requestPermissions: call('PushNotifications', 'requestPermissions', { receive: 'granted' }),
          register: call('PushNotifications', 'register', () => { setTimeout(() => N.fire('PushNotifications.registration', { value: 'tok123' }), 10); }),
          unregister: call('PushNotifications', 'unregister') },
      } };
    }, [platform, perm]);
    if (mode && mode.clip) await page.addInitScript(c => { if (!sessionStorage.clipSet) { sessionStorage.clipSet = 1; self.__clip = c; } }, mode.clip);
    await page.goto(`${base}/?local`, { waitUntil: 'domcontentloaded' });
    await body(page, alerts);
  });
}
// The first launch after installing from the App Store: the invite comes over on the
// clipboard, once, and the welcome screen takes it from there.
await withNative({ wheel: false, clip: 'quota-invite:samSAM123456' }, async page => {
  await page.waitForTimeout(1600);
  check('first launch, signed out: an invite on the clipboard is picked up',
    await page.evaluate(() => pendingJoin() === 'samSAM123456'));
  check('  and the clipboard is cleared', await page.evaluate(() => self.__clip === ''));
  check('  and the welcome screen names the group', /Sam invited you to Mornings/.test(await page.innerHTML('#app')));
  await page.evaluate(() => setPending(''));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1400);
  check('  and the clipboard is never read again', await page.evaluate(() => !__native.calls.includes('Clipboard.read') && localStorage.clipLooked === '1'));
});
await withNative({ wheel: false, clip: 'shopping list: eggs, milk' }, async page => {
  await page.waitForTimeout(1600);
  check('first launch with something else on the clipboard: nothing taken, nothing cleared',
    await page.evaluate(() => pendingJoin() === '' && self.__clip === 'shopping list: eggs, milk' && !__native.calls.includes('Clipboard.write')));
});
await withNative({ ...SIGNED_IN, wheel: false, clip: 'quota-invite:samSAM123456' }, async page => {
  await page.waitForTimeout(1600);
  check('first launch signed in: the clipboard is not read',
    await page.evaluate(() => !__native.calls.includes('Clipboard.read') && pendingJoin() === ''));
});
// What the widgets need to pick their moment and fill the Countdown: whether anything went in
// today, and the first quota still short, as a number, what of, where and how far in.
await withNative({ ...SIGNED_IN, wheel: false }, async page => {
  await page.waitForTimeout(1600);
  const snap = add => page.evaluate(n => {
    S.totals = S.totals.filter(t => !(t.u === 'u1' && t.d === today()));
    if (n != null) S.totals.push({g: 1, u: 'u1', d: today(), m: 'pushups', n});
    __native.quota = []; syncPhone(new Date());
    return (__native.quota.filter(x => x.fn === 'setWidget').at(-1) || {}).a;
  }, add);
  const none = await snap(null);
  check('with nothing in today the widget is told nothing was posted', none.posted === false && none.done === false, JSON.stringify(none));
  check('  and the Countdown gets the whole quota, what of, where, and none of it done',
    none.cdLeft === 50 && none.cdMetric === 'pushups' && none.cdGroup === 'Mornings' && none.cdPct === 0, JSON.stringify(none));
  const part = await snap(20);
  check('partway: posted, not done, 30 left', part.posted === true && part.done === false && part.left === '30 pushups'
    && part.cdLeft === 30 && part.cdPct === 0.4, JSON.stringify(part));
  const zero = await snap(0);
  check('  and a 0 is posting too', zero.posted === true && zero.cdLeft === 50, JSON.stringify(zero));
  const all = await snap(50);
  check('done: nothing left for the Countdown', all.done === true && all.cdLeft === 0 && all.cdPct === 1, JSON.stringify(all));
  check('  and the snapshot carries the goals list beside the old keys', Array.isArray(all.goals) && all.goals.length >= 1
    && all.goals[0].group === 'Mornings' && all.goals[0].done === true && all.goals[0].left === 0, JSON.stringify(all.goals));
  // The Countdown widget's goals: unfinished first, the last posted towards first, else the
  // group hit most in 30 days; then nearest done; finished after, last finished first; no
  // rest-day group; five at most.
  const order = await page.evaluate(() => {
    const was = {g: S.groups, t: S.totals, h: S.hist, f: S.flags};
    const T = today(), off = (new Date().getDay() + 1) % 7, D = n => daysAgo(n);
    const grp = (id, name, quotas, extra = {}) => ({id, name, quotas, members: ['u1'], schedule: 'daily', ...extra});
    S.flags = [];
    S.groups = [grp(91, 'A', [{metric: 'pushups', target: 60}]), grp(92, 'B', [{metric: 'pages', target: 40}]),
      grp(93, 'C', [{metric: 'dips', target: 1}]), grp(94, 'Rest', [{metric: 'laps', target: 5}], {schedule: 'days', active_days: [off]}),
      grp(95, 'E', [{metric: 'squats', target: 10}, {metric: 'lunges', target: 10}]), grp(96, 'F', [{metric: 'miles', target: 2}])];
    const row = (g, m, n, d = T, ts = 0, id = `x${g}${m}${d}${ts}`) => { S.totals.push({g, u: 'u1', d, m, n}); S.hist.push({id, groupId: g, userId: 'u1', day: d, metric: m, amount: n, ts}); };
    const run = f => { S.totals = []; S.hist = []; f(); return goalsForPhone('u1').map(x => `${x.group}:${x.metric}:${x.left}:${x.done ? 1 : 0}`); };
    const out = {
      // Nothing today: C was hit on the most days, so C first; the rest by nearest done (all 0), app order.
      fresh: run(() => { for (let i = 1; i <= 5; i++) row(93, 'dips', 1, D(i)); row(92, 'pages', 40, D(1)); }),
      // B posted at 1, A at 2: A is most recent, first; then B (nearer done than the others).
      recent: run(() => { row(92, 'pages', 30, T, 1); row(91, 'pushups', 10, T, 2); }),
      // A finished at 5, C at 9: both after the unfinished, C first; B was last posted towards.
      finished: run(() => { row(91, 'pushups', 60, T, 5); row(93, 'dips', 1, T, 9); row(92, 'pages', 5, T, 3); }),
      count: run(() => {}).length,
    };
    S.groups = was.g; S.totals = was.t; S.hist = was.h; S.flags = was.f;
    return out;
  });
  check('goals: nothing posted today, the group hit most in 30 days first', order.fresh[0] === 'C:dips:1:0', JSON.stringify(order.fresh));
  check('  a rest-day group is left out, and five at most', order.count === 5 && !order.fresh.some(x => x.startsWith('Rest')), JSON.stringify(order));
  check('  the goal posted towards most recently today comes first, then nearest done',
    order.recent[0] === 'A:pushups:50:0' && order.recent[1] === 'B:pages:10:0', JSON.stringify(order.recent));
  check('  finished ones after the unfinished, the last finished first (A, finished earlier, falls off the five)',
    order.finished[0] === 'B:pages:35:0' && order.finished.length === 5 && order.finished[4] === 'C:dips:0:1'
    && !order.finished.some(x => x.startsWith('A:')), JSON.stringify(order.finished));
  // The card's push token and its end come back as plugin events, which go to the server.
  check('the countdown card\'s token and its end are listened for', await page.evaluate(() =>
    ['countdownToken', 'countdownEnded', 'countdownStartToken'].every(e => (__native.listeners[`Quota.${e}`] || []).length === 1)));
  check('the line of the day is one of the fourteen, in turn, the same for a date wherever it is asked',
    await page.evaluate(() => lineOfDay('1970-01-01').n === 1 && lineOfDay('1970-01-14').n === 14 && lineOfDay('1970-01-15').n === 1
      && lineOfDay('2026-11-10').line === MOTIVATION[(dayNo('2026-11-10') % 14)] && MOTIVATION.length === 14));
  await page.evaluate(() => { __native.quota = []; return logout(); });
  await page.waitForTimeout(300);
  const out = (await page.evaluate(() => __native.quota)).filter(x => x.fn === 'setWidget').at(-1);
  check('signed out still says posted, so the widget knows the app is new enough for the art', out && out.a.signedIn === false && out.a.posted === false, JSON.stringify(out));
});

// The last step of setup: once the walkthrough is over, in the store app only, one screen
// about the widgets, and never again.
for (const [platform, theme] of [['ios', 'light'], ['android', 'dark']]) {
  await withNative({ ...NO_WHEEL, samToday: true }, async page => {
    await settle(page);
    await page.evaluate(t => { setTheme(t); localStorage.removeItem(`widgets:${me().id}`); }, theme);
    // Through to the last step, which leaves the proof sheet open: nothing on top of it.
    await page.evaluate(() => startTour());
    for (let i = 0; i < 6; i++) { await page.waitForTimeout(i === 5 ? 700 : 250); await page.locator('.tour .next').click().catch(() => {}); }
    await page.waitForTimeout(400);
    check(`${platform}: the widgets wait while the proof sheet is open`, /Post proof/.test(await page.locator('#dlg[open]').innerHTML().catch(() => ''))
      && !/You're all set/.test(await page.locator('#dlg').innerText().catch(() => '')));
    await page.evaluate(() => { dlg(); camClose && camClose(); });
    await page.waitForTimeout(900);
    const txt = await page.locator('#dlg[open]').innerText().catch(() => '');
    check(`${platform}: then the last step of setup is the widgets`, /You're all set/.test(txt)
      && /Add our widgets to stay on track\. Your streak and every goal left today, right on your home screen and lock screen\./.test(txt), txt);
    check(`${platform}:   with a check at the top`, await page.locator('#dlg .wsetup .tick svg').count() === 1);
    // The widgets as they really are, every size, on the iPhone. Android's are laid out
    // differently, so it gets the steps alone.
    const figs = await page.locator('#dlg .wrow figcaption').allInnerTexts();
    if (platform === 'ios') {
      check(`${platform}:   a preview of every widget, each size its own`, figs.join('|')
        === 'Streak · small|Streak · medium|Streak · large|Countdown · small|Countdown · medium|Countdown · large|Motivation · small|Motivation · medium|Streak · lock screen', figs.join('|'));
      await page.waitForFunction(() => [...document.querySelectorAll('#dlg .wrow img')].every(i => i.complete), null, { timeout: 4000 }).catch(() => {});
      const w = await page.evaluate(() => { const f = [...document.querySelectorAll('#dlg .wrow figure')], t = i => f[i].querySelector('.w').innerText.replace(/\s+/g, ' ').trim();
        const mo = f[6].querySelector('img');
        return {small: t(0), medium: t(1), large: t(2), cd: t(3), cdm: t(4), cdl: t(5), mot: t(7), lock: t(8), src: mo.getAttribute('src'), want: `widget/mascot-motivation-${String(lineOfDay().n).padStart(2, '0')}.webp`,
          line: lineOfDay().line, loaded: [...document.querySelectorAll('#dlg .wrow img')].every(i => i.naturalWidth > 0),
          sizes: f.map(x => { const r = x.querySelector('.w').getBoundingClientRect(); return Math.round(r.width / r.height * 100); })}; });
      check(`${platform}:   Streak says what the widget says`, w.small === '14 day streak 20 pushups left' && w.medium === '14 day streak 20 pushups left Sam and Maya are done'
        && w.large === `14 day streak Keep going! 20 pushups left 9:58:00 left ${w.line}`, JSON.stringify(w));
      check(`${platform}:   so do Countdown, Motivation and the lock screen`, w.cd === '20 left pushups · Mornings 9:58:00 left'
        && w.cdm === 'Mornings · 60 pushups 20 left Reading 15 left Cold plunge 1 left'
        && w.cdl === 'Mornings 20 left of 60 pushups 9:58:00 left Reading · of 40 pages 15 left Cold plunge · of 1 dip 1 left'
        && w.mot === `${w.line} 14 day streak` && w.lock === '14 days 14 day streak Not posted yet', JSON.stringify(w));
      check(`${platform}:   today's picture, the line's own, and every picture loads`, w.src === w.want && w.loaded, JSON.stringify(w));
      check(`${platform}:   in the widgets' own proportions`, w.sizes.join() === '100,214,95,100,214,95,100,214,290', w.sizes.join());
    } else check(`${platform}:   no preview of the iPhone's widgets`, !figs.length, figs.join('|'));
    const steps = await page.locator('#dlg .wsteps li').allInnerTexts();
    check(`${platform}:   and the steps for this phone`, platform === 'ios'
      ? steps.join('|') === 'Press and hold an empty spot on your home screen|Tap Edit, then Add Widget|Search \u201cQuota\u201d, pick one and swipe for small, medium or large'
      : steps.join('|') === 'Press and hold an empty spot on your home screen|Tap Widgets|Find Quota and pick one', steps.join('|'));
    check(`${platform}:   Got it, a black pill, and Not now`, await page.evaluate(() => {
      const g = document.querySelector('#dlg .gotit'), n = document.querySelector('#dlg .notnow');
      return g && n && /Got it/.test(g.textContent) && /Not now/.test(n.textContent) && parseFloat(getComputedStyle(g).borderTopLeftRadius) > 20;
    }));
    await page.locator(platform === 'ios' ? '#dlg .gotit' : '#dlg .notnow').click();
    await page.waitForTimeout(500);
    check(`${platform}:   which closes it`, !(await page.evaluate(() => $('#dlg').open)));
    await page.evaluate(() => { startTour(); endTour(); });
    await page.waitForTimeout(900);
    check(`${platform}:   and it never comes back`, !(await page.evaluate(() => $('#dlg').open && /You're all set/.test($('#dlg').innerText))));
  }, platform);
}
// Not in a browser: there are no widgets to add from the web.
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  await page.evaluate(() => { startTour(); endTour(); });
  await page.waitForTimeout(900);
  check('the web app never shows the widgets step', !(await page.evaluate(() => $('#dlg').open && /You're all set/.test($('#dlg').innerText))));
});

// The streak widgets and the countdown: the page tells the phone what the home screen says
// about today, and starts the countdown from 10:15pm while a quota is still owed.
await withNative({ ...SIGNED_IN, wheel: false }, async page => {
  await page.waitForTimeout(1600);
  const q = () => page.evaluate(() => __native.quota);
  const w = (await q()).filter(x => x.fn === 'setWidget').at(-1);
  check('the widget is told the streak the home screen shows', w && w.a.signedIn && w.a.day === await page.evaluate(() => today())
    && w.a.streak === await page.evaluate(() => headStreak(me().id).n) && w.a.unit === 'day', JSON.stringify(w));
  // Nothing posted today, and it is 10:30pm.
  await page.evaluate(() => { S.totals = S.totals.filter(t => !(t.u === 'u1' && t.d === today()));
    S.posts = S.posts.filter(p => !(p.userId === 'u1' && p.day === today())); __native.quota = []; });
  const at = (h, m) => page.evaluate(([h, m]) => { const d = new Date(); d.setHours(h, m, 0, 0); syncPhone(d); }, [h, m]);
  await at(21, 30);
  check('  before 10:15 there is no countdown', !(await q()).some(x => x.fn === 'startCountdown'));
  check('  but the widget is told today is not done', (await q()).some(x => x.fn === 'setWidget' && x.a.done === false && x.a.due === true));
  await at(22, 30);
  const st = (await q()).filter(x => x.fn === 'startCountdown');
  const midnight = await page.evaluate(() => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime() / 1000; });
  check('  from 10:15 the countdown starts, running to midnight', st.length === 1 && st[0].a.deadline === midnight && /\d+ \w+/.test(st[0].a.left),
    JSON.stringify(st));
  await at(22, 31);
  check('    and is not started again while nothing has changed', (await q()).filter(x => x.fn === 'startCountdown').length === 1);
  await page.evaluate(() => { const g = myGroups()[0]; g.quotas.forEach(qq => S.totals.push({g: g.id, u: 'u1', d: today(), m: qq.metric, n: qq.target})); });
  await at(22, 40);
  const end = (await q()).filter(x => x.fn === 'endCountdown').at(-1);
  check('  posting ends it, as done', end && end.a.done === true, JSON.stringify(end));
  check('    and the widget turns to done', (await q()).filter(x => x.fn === 'setWidget').at(-1).a.done === true);
  await page.evaluate(() => { __native.fire('App.appUrlOpen', { url: 'hitquota://record' }); });
  await page.waitForTimeout(300);
  // Recording is the camera now, the same as +.
  const recOpen = () => page.evaluate(() => ($('#cam').open && CAM.for === 'post') || /Post proof/.test($('#dlg').open ? $('#dlg').innerHTML : ''));
  check('  tapping the countdown opens the camera to record', await recOpen());
  // Arriving before the app is signed in, it waits rather than being dropped.
  await page.evaluate(() => { dlg(); camClose(); const was = S.me; S.me = null; recordFromPhone(); self.__held = recordWanted; S.me = was; });
  check('    and one that arrives before the app is ready is held, not dropped', await page.evaluate(() => self.__held === true));
  await page.evaluate(() => load()); await page.waitForTimeout(600);
  check('    then opens it once it is', await recOpen());
  await page.evaluate(() => { dlg(); __native.quota = []; return logout(); });
  await page.waitForTimeout(300);
  check('  logging out tells the widget nobody is signed in', (await q()).some(x => x.fn === 'setWidget' && x.a.signedIn === false));
});

// The lock screen countdown can be switched off, on this phone, from Settings. Off ends the
// card at once with no celebration and drops the token even with no card known to this run;
// on asks again straight away.
await withNative({ ...SIGNED_IN, wheel: false, keepDeletes: ['live_activity_tokens'] }, async page => {
  await page.waitForTimeout(1600);
  await page.evaluate(() => { S.totals = S.totals.filter(t => !(t.u === 'u1' && t.d === today()));
    S.posts = S.posts.filter(p => !(p.userId === 'u1' && p.day === today())); openSettings(); });
  await page.waitForTimeout(400);
  const row = page.locator('#app .li:has-text("Lock screen countdown")');
  check('the native app has a lock screen countdown switch, on to begin with', await row.count() === 1
    && await row.locator('.sw.on').count() === 1 && /On\. Counts down to midnight on your lock screen until you've posted\./.test(await row.innerText()));
  check('  directly under Notifications', await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#app .li')].map(r => r.textContent);
    const n = rows.findIndex(t => /Notifications/.test(t));
    return n >= 0 && /Lock screen countdown/.test(rows[n + 1] || '');
  }));
  await page.evaluate(() => { __native.quota = []; self.__kept = []; });
  await row.click();
  await page.waitForTimeout(300);
  const off = await page.evaluate(() => ({ saved: localStorage.getItem('quota.countdown'), quota: __native.quota, kept: self.__kept }));
  check('  turning it off saves it on this phone and moves the switch', off.saved === 'off' && await row.locator('.sw.on').count() === 0
    && /Off\. Nothing shows on your lock screen\. You'll still get your normal reminders\./.test(await row.innerText()), JSON.stringify(off));
  check('  ends any card at once, without the done celebration', off.quota.some(x => x.fn === 'endCountdown' && x.a.done === false), JSON.stringify(off.quota));
  check('  and drops the token on the server, even with no card known to this run',
    off.kept.some(x => x.t === 'live_activity_tokens' && x.user_id === 'u1'), JSON.stringify(off.kept));
  await page.evaluate(() => { __native.quota = []; const d = new Date(); d.setHours(22, 30, 0, 0); syncPhone(d); });
  check('  while off, 10:30pm with a quota owed starts no card', !(await page.evaluate(() => __native.quota)).some(x => x.fn === 'startCountdown'));
  // Back on, late with something owed: the card comes up now, not at some later tick.
  await page.evaluate(() => { __native.quota = []; const real = syncPhone; self.__synced = 0;
    syncPhone = (d) => { self.__synced++; const t = new Date(); t.setHours(22, 35, 0, 0); return real(d || t); }; });
  await row.click();
  await page.waitForTimeout(300);
  const on = await page.evaluate(() => ({ saved: localStorage.getItem('quota.countdown'), synced: self.__synced, quota: __native.quota }));
  check('  turning it on saves it, moves the switch and syncs at once', on.saved === 'on' && on.synced >= 1 && await row.locator('.sw.on').count() === 1, JSON.stringify(on));
  check('    which starts the card when it is already late and something is owed', on.quota.some(x => x.fn === 'startCountdown'), JSON.stringify(on.quota));
});

// ---- the card started from the server (schema v77)
await withNative({ ...SIGNED_IN, wheel: false }, async page => {
  await page.waitForTimeout(1600);
  check('a phone with no start token saves nothing, and asks once', (await page.evaluate(() => __native.quota)).filter(x => x.fn === 'startToken').length === 1
    && !(await page.evaluate(() => self.__rpcs)).includes('save_countdown_start'));
  await page.evaluate(() => { self.__starts = []; const real = sb.rpc.bind(sb); sb.rpc = (fn, a) => { if (!/countdown_start/.test(fn)) return real(fn, a);
    self.__starts.push({fn, a}); return Promise.resolve(self.__noStart ? {error: {code: 'PGRST202'}} : {data: fn === 'save_countdown_start' ? 'key-1' : null, error: null}); }; __native.quota = []; });
  await page.evaluate(() => __native.fire('Quota.countdownStartToken', { token: 'aa11' })); await page.waitForTimeout(200);
  const got = await page.evaluate(() => ({ s: self.__starts, q: __native.quota.filter(x => x.fn === 'allowStart'), phone: localStorage['quota.phone'] }));
  check('  one that comes later is saved for this phone, with its time zone', got.s.length === 1 && got.s[0].a.p_token === 'aa11' && got.s[0].a.p_phone === got.phone && got.phone.length >= 8 && /\w/.test(got.s[0].a.p_tz), JSON.stringify(got));
  check('  and the phone is given the key to answer with', got.q.length === 1 && got.q[0].a.key === 'key-1' && /^https?:/.test(got.q[0].a.url) && got.q[0].a.anon.length > 20, JSON.stringify(got.q));
  await page.evaluate(() => { syncPhone(); syncPhone(); }); await page.waitForTimeout(100);
  check('  and not again the same day', await page.evaluate(() => self.__starts.length === 1));
  await page.evaluate(() => { __native.quota = []; toggleCountdown(); }); await page.waitForTimeout(150);
  check('switching the countdown off takes it back from the server and the phone', await page.evaluate(() => self.__starts.at(-1).fn === 'drop_countdown_start' && self.__starts.at(-1).a.p_phone === localStorage['quota.phone']
    && __native.quota.some(x => x.fn === 'forbidStart')), JSON.stringify(await page.evaluate(() => self.__starts)));
  await page.evaluate(() => { __native.fire('Quota.countdownStartToken', { token: 'bb22' }); syncPhone(); }); await page.waitForTimeout(150);
  check('  and nothing is saved while it is off', await page.evaluate(() => self.__starts.length === 2));
  await page.evaluate(() => { __native.startToken = 'bb22'; toggleCountdown(); }); await page.waitForTimeout(150);
  check('  on again saves it again', await page.evaluate(() => self.__starts.at(-1).fn === 'save_countdown_start' && self.__starts.at(-1).a.p_token === 'bb22'));
  await page.evaluate(() => { __native.quota = []; self.__starts = []; return logout(); }); await page.waitForTimeout(300);
  check('signing out takes it back too', await page.evaluate(() => self.__starts.some(x => x.fn === 'drop_countdown_start') && __native.quota.some(x => x.fn === 'forbidStart')));
});

await withNative(SIGNED_IN, async page => {
  await page.waitForTimeout(1600);
  check('inside the native app nothing asks to be added to a home screen',
    await page.isHidden('#a2hs') && await page.evaluate(() => isStandalone()));
  check('  no service worker is registered', (await page.evaluate(() => navigator.serviceWorker.getRegistrations())).length === 0);
  check('  and the status bar is told the theme', (await page.evaluate(() => __native.calls)).includes('StatusBar.setStyle'));
  await page.evaluate(() => toggleReact(100, '🔥')); await page.waitForTimeout(100);
  check('  a reaction is felt', (await page.evaluate(() => __native.calls)).includes('Haptics.impact'));
  await page.evaluate(() => enablePush()); await page.waitForTimeout(300);
  const subs = await page.evaluate(() => self.__pushsubs || []);
  check('  notifications register with Apple and keep the token', subs.some(x => x.endpoint === 'apns:tok123' && x.user_id === 'u1')
    && await page.evaluate(() => S.push === 'on' && localStorage.getItem('quota.push') === 'u1|apns:tok123'), JSON.stringify(subs));
  await page.evaluate(() => { openSettings(); }); await page.waitForTimeout(400);
  await page.evaluate(() => __native.fire('App.backButton')); await page.waitForTimeout(400);
  check("  Android's back button goes back rather than out", await page.evaluate(() => !S.settings));
  await page.evaluate(() => pickPhoto(null)); await page.waitForTimeout(200);
  check('  photos turned off in Settings is said in words, with where to fix it',
    /can't use your photos/.test(await page.innerText('#dlg')) && /Settings/.test(await page.innerText('#dlg')));
  await page.evaluate(() => { dlg(); openSettings(); }); await page.waitForTimeout(400);
  await page.evaluate(() => { __native.fire('PushNotifications.pushNotificationActionPerformed', {notification: {data: {url: 'https://app.hitquota.app/#post-100'}}}); });
  await page.waitForTimeout(500);
  check('  a tapped notification takes you to what it was about', await page.evaluate(() => !S.settings && S.tab === 'feed' && location.hash === ''));
}, 'ios');
// Notifications follow the account (v72). A phone account A used, now signed in as B (u1
// here): the same token is registered again under B, through claim_push, even though it has
// not changed. Signing out lets go of it before the session goes, ends the card and clears
// the widgets; the token stays on for the phone under nobody's name.
const phonePush = page => page.evaluate(async () => {
  Capacitor.Plugins.PushNotifications.checkPermissions = () => Promise.resolve({ receive: 'granted' });
  await refreshPush(); await new Promise(r => setTimeout(r, 300));
  return { calls: self.__pushcalls || [], subs: self.__pushsubs || [], said: localStorage.getItem('quota.push'), push: S.push };
});
const outWatch = page => page.evaluate(() => { __native.quota = []; self.__pushcalls = [];
  const so = sb.auth.signOut; sb.auth.signOut = (...a) => { self.__pushcalls.push({ fn: 'signOut' }); return so(...a); }; });
await withNative({ ...SIGNED_IN, wheel: false }, async page => {
  await page.waitForTimeout(1600);
  await page.evaluate(() => localStorage.setItem('quota.push', 'uA|apns:tok123'));
  let r = await phonePush(page);
  check('a phone A registered, signed in as B: the same token is claimed for B', r.push === 'on'
    && r.calls.some(c => c.fn === 'claim_push' && c.p_endpoint === 'apns:tok123') && r.said === 'u1|apns:tok123'
    && r.subs.filter(x => x.endpoint === 'apns:tok123').every(x => x.user_id === 'u1'), JSON.stringify(r));
  await page.evaluate(() => { self.__pushcalls = []; });
  r = await phonePush(page);
  check('  and once it is B\'s, opening the app again does not claim it again', !r.calls.length, JSON.stringify(r.calls));
  await page.evaluate(() => localStorage.setItem('quota.push', 'apns:tok123'));
  r = await phonePush(page);
  check('  a token kept the old way, with nobody\'s name on it, is claimed too', r.calls.some(c => c.fn === 'claim_push') && r.said === 'u1|apns:tok123', JSON.stringify(r));
  await page.evaluate(() => { card = {id: 'card-1', token: 'x'.repeat(32), deadline: Date.now() / 1000 + 3600}; });
  await outWatch(page);
  await page.evaluate(() => logout());
  await page.waitForTimeout(300);
  const out = await page.evaluate(() => ({ calls: self.__pushcalls, quota: __native.quota, said: localStorage.getItem('quota.push'), me: !!S.me }));
  const rel = out.calls.findIndex(c => c.fn === 'release_push' && c.p_endpoint === 'apns:tok123'), so = out.calls.findIndex(c => c.fn === 'signOut');
  check('signing out releases this phone\'s token before the session goes', rel >= 0 && so > rel && !out.me, JSON.stringify(out.calls));
  check('  ends the countdown card without a celebration', out.quota.some(x => x.fn === 'endCountdown' && x.a.done === false), JSON.stringify(out.quota));
  check('  clears the widgets at once', out.quota.findIndex(x => x.fn === 'setWidget' && x.a.signedIn === false) >= 0
    && !out.quota.some(x => x.fn === 'setWidget' && x.a.signedIn), JSON.stringify(out.quota));
  check('  and keeps notifications on for the phone, under nobody\'s name', out.said === 'apns:tok123', out.said);
});
// The same, before v72 is run: the functions are not there, so it does what it did before
// (an upsert, a delete) and nothing breaks.
await withNative({ ...SIGNED_IN, wheel: false, noPushRpc: true, keepDeletes: ['push_subscriptions'] }, async page => {
  await page.waitForTimeout(1600);
  await page.evaluate(() => localStorage.setItem('quota.push', 'uA|apns:tok123'));
  const r = await phonePush(page);
  check('without v72 the claim falls back to the plain upsert, for B', r.subs.some(x => x.endpoint === 'apns:tok123' && x.user_id === 'u1')
    && r.said === 'u1|apns:tok123' && await page.isHidden('#err'), JSON.stringify(r));
  await outWatch(page);
  await page.evaluate(() => logout());
  await page.waitForTimeout(300);
  const kept = await page.evaluate(() => ({ kept: self.__kept || [], me: !!S.me }));
  check('  and sign-out falls back to deleting its own row', !kept.me
    && kept.kept.some(x => x.t === 'push_subscriptions' && x.endpoint === 'apns:tok123' && x.user_id === 'u1'), JSON.stringify(kept));
});
// No connection at sign-out: three seconds, then signed out anyway.
await withNative({ ...SIGNED_IN, wheel: false, releaseHangs: true }, async page => {
  await page.waitForTimeout(1600);
  await page.evaluate(() => localStorage.setItem('quota.push', 'u1|apns:tok123'));
  const t = await page.evaluate(async () => { const t0 = Date.now(); await logout(); return { ms: Date.now() - t0, me: !!S.me, said: localStorage.getItem('quota.push') }; });
  check('a sign-out that cannot reach the server still signs out, in about three seconds', !t.me && t.ms >= 2900 && t.ms < 4500 && t.said === 'apns:tok123', JSON.stringify(t));
});
// On the web, the browser's subscription goes with whoever is signed in the same way.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    localStorage.setItem('quota.push', 'uA|https://push.example/abc');
    const sub = { endpoint: 'https://push.example/abc', toJSON: () => ({ keys: { p256dh: 'pk', auth: 'ak' } }) };
    await keepWebPush(sub);
    return { calls: self.__pushcalls || [], said: localStorage.getItem('quota.push') };
  });
  check('on the web, a browser A subscribed is claimed for B with its keys', r.said === 'u1|https://push.example/abc'
    && r.calls.some(c => c.fn === 'claim_push' && c.p_endpoint === 'https://push.example/abc' && c.p_p256dh === 'pk' && c.p_auth === 'ak'), JSON.stringify(r));
  await page.evaluate(() => { self.__pushcalls = []; return logout(); });
  const out = await page.evaluate(() => ({ calls: self.__pushcalls, said: localStorage.getItem('quota.push') }));
  check('  and signing out releases it', out.calls.some(c => c.fn === 'release_push' && c.p_endpoint === 'https://push.example/abc')
    && out.said === 'https://push.example/abc', JSON.stringify(out));
});
// In the App Store app, front and back is both cameras at once, by the app's own camera:
// the page finds it by itself, hands over to it in pictures and in clips, and takes back
// what it gives as the take. Where the phone can't, it is the page's one-then-the-other.
await withNative(SIGNED_IN, async page => {
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    const N = self.__native; N.dual = [];
    self.__dualAnswer = 'photo';
    Capacitor.convertFileSrc = p => p;
    Capacitor.Plugins.DualCam = {
      isAvailable: () => Promise.resolve({available: true}),
      capture: o => { N.dual.push(o);
        if (self.__dualAnswer === 'cancel') return Promise.reject(Object.assign(new Error('Closed.'), {code: 'CANCELLED'}));
        if (self.__dualAnswer === 'none') return Promise.reject(Object.assign(new Error('no'), {code: 'UNAVAILABLE'}));
        // Closed after Photo / Video was changed on the app's screen: it says which it was left on.
        if (self.__dualAnswer === 'cancel-other') return Promise.reject(Object.assign(new Error('Closed.'), {code: 'CANCELLED', data: {mode: o.mode === 'video' ? 'photo' : 'video'}}));
        const video = self.__dualAnswer === 'switched' ? o.mode !== 'video' : o.mode === 'video';
        const url = URL.createObjectURL(new Blob([new Uint8Array(4096)], {type: video ? 'video/mp4' : 'image/jpeg'}));
        return Promise.resolve({path: url, mime: video ? 'video/mp4' : 'image/jpeg', seconds: video ? 42.5 : 0}); },
    };
    self.__got = [];
    camPicked = async i => { const f = i.files[0]; self.__got.push({name: f.name, type: f.type, own: f.ownCam, size: f.size}); };
  });
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  await page.evaluate(() => openCam('post')); await ready();
  check('in the app the camera finds both-at-once by itself', await page.evaluate(() => nativeDual === true));
  check('  and offers front and back for a clip too', await page.evaluate(() => CAM.mode === 'video' && !$('#camdual').hidden));
  await page.evaluate(() => camDualTap()); await page.waitForTimeout(300);
  const v = await page.evaluate(() => ({calls: __native.dual, got: __got, open: $('#cam').open, stream: !!CAM.stream}));
  check('  a clip of both is recorded by the app, with no time limit', v.calls.length === 1 && v.calls[0].mode === 'video' && v.calls[0].maxSeconds === 0, JSON.stringify(v));
  check('    with the flash as it was set (off)', v.calls[0].flash === false, JSON.stringify(v));
  check('    and comes back as the take, its length known', v.got.length === 1 && v.got[0].type === 'video/mp4' && v.got[0].own === 42.5 && v.got[0].size === 4096, JSON.stringify(v));
  check('    with the page camera off', !v.open && !v.stream, JSON.stringify(v));
  await page.evaluate(() => openCam('post', true)); await ready();
  await page.evaluate(() => { CAM.flash = true; camDualTap(); }); await page.waitForTimeout(300);
  const ph = await page.evaluate(() => ({calls: __native.dual, got: __got}));
  check('  a picture of both comes back as a picture', ph.calls.at(-1).mode === 'photo' && ph.got.at(-1).type === 'image/jpeg', JSON.stringify(ph));
  check('    the flash going with it when it is on', ph.calls.at(-1).flash === true, JSON.stringify(ph));
  await page.evaluate(() => { self.__dualAnswer = 'cancel'; openCam('story'); }); await ready();
  await page.evaluate(() => camDualTap()); await page.waitForTimeout(200); await ready();
  const c = await page.evaluate(() => ({calls: __native.dual, open: $('#cam').open, stream: !!CAM.stream, n: __got.length}));
  check('  a story clip is held to the length of a story', c.calls.at(-1).maxSeconds === 10, JSON.stringify(c));
  check('  closing it comes back to the page camera, running', c.open && c.stream && c.n === 2, JSON.stringify(c));
  // The app's camera screen has its own Photo / Video switch: what comes back is whichever
  // it was left on, and the page follows it.
  await page.evaluate(() => { CAM.mode = 'video'; self.__dualAnswer = 'cancel-other'; camDualTap(); }); await page.waitForTimeout(200); await ready();
  const co = await page.evaluate(() => ({mode: CAM.mode, on: $('#cammodes .on').dataset.m, saved: localStorage.getItem('quota.storyMode')}));
  check('  closing it after switching to Photo there comes back to the page camera in Photo', co.mode === 'photo' && co.on === 'photo' && co.saved === 'photo', JSON.stringify(co));
  await page.evaluate(() => { self.__dualAnswer = 'switched'; camDualTap(); }); await page.waitForTimeout(300);
  const sw = await page.evaluate(() => ({call: __native.dual.at(-1), got: __got.at(-1)}));
  check('  a story opened on Photo is still held to a story\'s length if it is switched to Video there', sw.call.mode === 'photo' && sw.call.maxSeconds === 10, JSON.stringify(sw));
  check('  and what comes back as a clip is taken as a clip', sw.got.type === 'video/mp4' && sw.got.name === 'clip.mp4' && sw.got.own === 10, JSON.stringify(sw));
  await page.evaluate(() => { self.__dualAnswer = 'cancel'; openCam('story'); }); await ready();
  await page.evaluate(() => { self.__dualAnswer = 'none'; camModeTo('photo'); }); await ready();
  await page.evaluate(() => camDualTap()); await page.waitForTimeout(200); await ready();
  const f = await page.evaluate(() => ({native: nativeDual, dual: CAM.dual, note: $('#camnote').textContent}));
  check('  a phone that turns out not to manage it falls back to one then the other', f.native === false && f.dual === true && /one then the other/.test(f.note), JSON.stringify(f));
  await page.evaluate(() => camModeTo('video')); await ready();
  check('    and stops offering it for clips', await page.evaluate(() => $('#camdual').hidden));
  await page.evaluate(() => camClose());
}, 'ios');
// The same page in a browser has no app camera to hand to.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => openCam('post'));
  await page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  check('in a browser front and back is not offered for a clip', await page.evaluate(() => nativeDual === null && $('#camdual').hidden));
  await page.evaluate(() => camClose());
});

// The front flash for a picture is the whole screen, white, held long enough for the
// camera to see by it, and the picture taken while it is lit.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  await page.evaluate(() => { localStorage.removeItem('quota.camFacing'); openCam('post', true); }); await ready();
  if (!(await page.evaluate(() => $('#campre').classList.contains('mirror')))) { await page.evaluate(() => camFlip()); await ready(); }
  check('a flash is there on the front camera for a picture', await page.locator('#camflash').isVisible());
  await page.locator('#camflash').click();
  const seen = await page.evaluate(async () => {
    const fx = $('#camflashfx'), out = {};
    self.camDeliver = f => { out.got = f.type; };
    const t0 = Date.now(); camShutter();
    await new Promise(r => setTimeout(r, 400));
    const b = fx.getBoundingClientRect(), cs = getComputedStyle(fx);
    out.white = fx.classList.contains('white') && cs.backgroundColor === 'rgb(255, 255, 255)' && cs.opacity === '1';
    out.full = b.width >= innerWidth - 1 && b.height >= innerHeight - 1;
    while (fx.classList.contains('white') && Date.now() - t0 < 3000) await new Promise(r => setTimeout(r, 20));
    out.held = Date.now() - t0;
    await new Promise(r => setTimeout(r, 300));
    return out;
  });
  check('  the whole screen goes white', seen.white && seen.full, JSON.stringify(seen));
  check('    for long enough for the camera to see by it', seen.held >= 850, JSON.stringify(seen));
  check('    and the picture is taken', seen.got === 'image/jpeg', JSON.stringify(seen));
  await page.evaluate(() => camClose());
});

// Flipping the camera keeps the last picture up until the new one is really there, never
// the new one drawn as a small box first.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  await page.evaluate(() => openCam('post')); await ready();
  const mid = await page.evaluate(() => new Promise(done => {
    const was = $('#campre');
    // Looked at the moment the new picture goes in.
    const mo = new MutationObserver(() => {
      const now = $('#campre');
      if (!now || now === was) return;
      mo.disconnect();
      const still = document.querySelector('#cam .camfreeze:not(.going)'), b = still && still.getBoundingClientRect();
      done({covered: !!still && getComputedStyle(still).opacity === '1' && +getComputedStyle(still).zIndex >= 1
          && b.width >= innerWidth - 2 && b.height >= innerHeight - 2,
        // Under the still, the new one is laid out at full size and drawn, not held back hidden:
        // a phone gets to settle its size while it is covered.
        newUnder: !now.classList.contains('camwait') && getComputedStyle(now).opacity === '1'
          && now.getBoundingClientRect().width >= innerWidth - 2,
        oldGone: was.isConnected && was.classList.contains('camold')});
    });
    mo.observe($('#camview'), {childList: true});
    camFlip();
  }));
  check('flipping keeps the last picture up, full screen, while the new camera starts', mid.covered && mid.oldGone, JSON.stringify(mid));
  check('  with the new one laid out at full size under it', mid.newUnder, JSON.stringify(mid));
  await ready();
  const after = await page.evaluate(() => ({shown: !$('#campre').classList.contains('camwait'), old: document.querySelectorAll('#cam video').length}));
  check('  then shows the new one, and lets the last one go', after.shown && after.old === 1, JSON.stringify(after));
  await page.waitForTimeout(300);
  check('  the still fades out and is gone', await page.evaluate(() => !document.querySelector('#cam .camfreeze')));
  await page.evaluate(() => camClose());
  check('  closing leaves nothing behind', await page.evaluate(() => document.querySelectorAll('#cam video').length === 1 && !$('#campre').srcObject));
});

// The second clip of a sitting came up on an iPhone as a small box in a black screen: the
// picture element reused from the first one. Every camera gets a fresh one, filling the screen.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  await page.evaluate(() => openCam('post')); await ready();
  await page.evaluate(() => { self.__first = $('#campre'); camClose(); });
  await page.evaluate(() => openCam('post')); await ready();
  const r = await page.evaluate(() => { const v = $('#campre'), b = v.getBoundingClientRect();
    return {fresh: v !== self.__first, one: document.querySelectorAll('#campre').length, w: b.width, h: b.height,
      iw: innerWidth, ih: innerHeight, fit: getComputedStyle(v).objectFit, playing: !!v.srcObject && v.videoWidth > 0,
      old: self.__first.srcObject === null && !self.__first.isConnected}; });
  check('opening the camera again gets a fresh picture, not the last one', r.fresh && r.one === 1 && r.old, JSON.stringify(r));
  check('  filling the whole screen', Math.abs(r.w - r.iw) < 2 && Math.abs(r.h - r.ih) < 2 && r.fit === 'cover' && r.playing, JSON.stringify(r));
  await page.evaluate(() => camModeTo('photo')); await ready();
  check('  and so does changing mode', await page.evaluate(() => { const b = $('#campre').getBoundingClientRect();
    return Math.abs(b.width - innerWidth) < 2 && Math.abs(b.height - innerHeight) < 2 && document.querySelectorAll('#campre').length === 1; }));
  await page.evaluate(() => camClose());
});

// Opening the camera is never a black screen while the phone starts it: the app shows,
// dimmed and blurred, under the controls, and the picture fades in once it is really there.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  const first = await page.evaluate(() => {
    openCam('post');
    const d = $('#cam'), bd = getComputedStyle(d, '::backdrop');
    return {cold: d.classList.contains('cold'), bg: getComputedStyle(d).backgroundColor,
      hidden: getComputedStyle($('#campre')).opacity === '0', blur: /blur/.test(bd.backdropFilter || bd.webkitBackdropFilter || ''),
      controls: !$('#camgo').hidden && getComputedStyle($('#camgo')).visibility !== 'hidden'};
  });
  check('opening the camera shows the app under the controls, not black, until there is a picture',
    first.cold && first.bg !== 'rgb(0, 0, 0)' && /rgba\(0, 0, 0, 0\.\d+\)/.test(first.bg) && first.hidden && first.controls, JSON.stringify(first));
  check('  dimmed and blurred', first.blur, JSON.stringify(first));
  await ready(); await page.waitForTimeout(350);
  const live = await page.evaluate(() => ({cold: $('#cam').classList.contains('cold'), bg: getComputedStyle($('#cam')).backgroundColor,
    op: getComputedStyle($('#campre')).opacity, fade: getComputedStyle($('#campre')).transitionProperty}));
  check('  then the picture fades in over a black screen', !live.cold && live.bg === 'rgb(0, 0, 0)' && live.op === '1' && /opacity|all/.test(live.fade), JSON.stringify(live));
  // An iPhone changes the camera's size just after it starts, and draws the new size small in
  // black until it lays the picture out again: the shrink after a flip.
  const rs = await page.evaluate(async () => {
    const v = $('#campre');
    v.dispatchEvent(new Event('resize'));
    const still = document.querySelector('#cam .camfreeze:not(.going)'), b = still && still.getBoundingClientRect();
    const covered = !!still && b.width >= innerWidth - 2 && b.height >= innerHeight - 2;
    await new Promise(r => setTimeout(r, 800));
    return {covered, gone: !document.querySelector('#cam .camfreeze'), same: $('#campre') === v, step: CAM.step};
  });
  check('the camera changing size under the picture puts a full-screen still of it over the top', rs.covered, JSON.stringify(rs));
  check('  until it has drawn a few frames at the new size, then lets it go', rs.gone && rs.same && rs.step === 'ready', JSON.stringify(rs));
  await page.evaluate(() => camClose());
  check('  closing leaves nothing cold behind', await page.evaluate(() => !$('#cam').classList.contains('cold') && !$('#cam').open));
  // Back from the app being put away, the camera starts again the same way: never black.
  await page.evaluate(() => openCam('post')); await ready();
  const back = await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {value: true, configurable: true});
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', {value: false, configurable: true});
    document.dispatchEvent(new Event('visibilitychange'));
    return $('#cam').classList.contains('cold');
  });
  check('  nor coming back to it after the app was put away', back);
  await ready();
  await page.evaluate(() => { delete document.hidden; camClose(); });
});

// Photo and Video are a switch on the camera screen: changing it changes the shutter, not
// the camera. The one running stays up, the same picture element and all.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const ready = () => page.waitForFunction(() => CAM.step === 'ready', null, {timeout: 8000});
  await page.evaluate(() => openCam('post')); await ready();
  const r = await page.evaluate(async () => {
    const s = CAM.stream, v = $('#campre'), vt = s.getVideoTracks()[0], mic0 = s.getAudioTracks()[0], real = startCam;
    let starts = 0;
    startCam = (...a) => { starts++; return real(...a); };
    const look = () => ({step: CAM.step, mode: CAM.mode, same: CAM.stream === s && $('#campre') === v && vt.readyState === 'live' && s.getVideoTracks()[0] === vt,
      mic: s.getAudioTracks().map(t => t.readyState), label: $('#camgo').getAttribute('aria-label'),
      on: $('#cammodes .on').dataset.m, pic: $('#camgo').classList.contains('pic'), still: !!document.querySelector('#cam .camfreeze')});
    camModeTo('photo'); const photo = look();
    camModeTo('video');
    while (CAM.step !== 'ready') await new Promise(r => setTimeout(r, 10));
    const video = look();
    startCam = real;
    return {starts, photo, video, hadMic: !!mic0, oldMic: mic0 && mic0.readyState};
  });
  check('switching to Photo is instant: the same camera, still running', r.photo.same && r.photo.step === 'ready' && r.photo.mode === 'photo' && r.starts === 0 && !r.photo.still, JSON.stringify(r));
  check('  the shutter takes pictures and Photo is the one lit', r.photo.label === 'Take picture' && r.photo.pic && r.photo.on === 'photo', JSON.stringify(r));
  check('  the microphone is let go of while it is a picture', r.hadMic && r.oldMic === 'ended' && r.photo.mic.length === 0, JSON.stringify(r));
  check('  and back to Video is the same camera again, the microphone added to it', r.video.same && r.video.step === 'ready' && r.video.label === 'Record'
    && !r.video.pic && r.video.on === 'video' && r.video.mic.length === 1 && r.video.mic[0] === 'live' && r.starts === 0, JSON.stringify(r));
  await page.waitForTimeout(250);         // the green fades in
  const seg = await page.evaluate(() => { const m = $('#cammodes'), on = m.querySelector('.on'), cs = getComputedStyle(m);
    return {round: parseFloat(cs.borderTopLeftRadius) > 10, bg: cs.backgroundColor !== 'rgba(0, 0, 0, 0)', on: getComputedStyle(on).backgroundColor}; });
  check('  the switch is one rounded control, the mode you are in filled green', seg.round && seg.bg && seg.on === 'rgb(47, 211, 111)', JSON.stringify(seg));
  const shot = await page.evaluate(async () => {
    camModeTo('photo');
    const got = new Promise(r => { self.camDeliver = f => r({type: f.type, size: f.size}); });
    camShutter();
    return Promise.race([got, new Promise(r => setTimeout(() => r(null), 4000))]);
  });
  check('  a picture taken after switching is a picture', shot && shot.type === 'image/jpeg' && shot.size > 1000, JSON.stringify(shot));
  await page.evaluate(() => { delete self.camDeliver; camClose(); });
  // A camera opened for a picture, flipped, then switched to Video: the microphone is added to
  // the camera that is running, which carries on.
  await page.evaluate(() => openCam('post', true)); await ready();
  await page.evaluate(() => camFlip()); await ready();
  const p2v = await page.evaluate(async () => {
    const s = CAM.stream, vt = s.getVideoTracks()[0], noMic = s.getAudioTracks().length === 0;
    camModeTo('video');
    while (CAM.step !== 'ready') await new Promise(r => setTimeout(r, 10));
    return {noMic, same: CAM.stream === s && s.getVideoTracks()[0] === vt && vt.readyState === 'live', mic: s.getAudioTracks().map(t => t.readyState)};
  });
  check('a camera opened for a picture gets the microphone added, not a new camera, for a clip', p2v.noMic && p2v.same && p2v.mic.join() === 'live', JSON.stringify(p2v));
  // And the clip it records has sound.
  const rec = await page.evaluate(async () => {
    const got = new Promise(r => { self.camDeliver = f => r({type: f.type, size: f.size}); });
    camShutter(); await new Promise(r => setTimeout(r, 1200)); camShutter();
    return Promise.race([got, new Promise(r => setTimeout(() => r(null), 6000))]).then(x => ({...x, kinds: CAM.rec ? 'still recording' : 'done'}));
  });
  check('  and records a clip on it', rec && /^video\//.test(rec.type) && rec.size > 1000, JSON.stringify(rec));
  await page.evaluate(() => { delete self.camDeliver; camClose(); });
});

// A swipe down over the page puts the keyboard away, like Messages. A tap (an emoji), a
// swipe up or sideways, or a drag inside the box being typed in does not.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const r = await page.evaluate(() => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;overflow:auto;z-index:99;background:#fff';
    box.innerHTML = '<div style="height:3000px"><textarea id="kbt"></textarea><input id="kbi"><div class="emoji"><button type="button" id="kbe" onpointerdown="event.preventDefault()">🔥</button></div><p id="kbp">a row</p></div>';
    document.body.append(box);
    const ta = $('#kbt'), row = $('#kbp');
    const touch = (type, el, x, y) => {
      const t = new Touch({identifier: 1, target: el, clientX: x, clientY: y});
      el.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t]}));
    };
    const swipe = (el, dx, dy) => {
      touch('touchstart', el, 100, 300);
      for (let i = 1; i <= 6; i++) touch('touchmove', el, 100 + dx * i / 6, 300 + dy * i / 6);
      touch('touchend', el, 100 + dx, 300 + dy);
    };
    const out = {};
    ta.focus();
    swipe(row, 0, -140); out.up = document.activeElement === ta;
    swipe(row, 140, 12); out.side = document.activeElement === ta;
    touch('touchstart', $('#kbe'), 50, 50); touch('touchend', $('#kbe'), 50, 50); out.tap = document.activeElement === ta;
    swipe(row, 0, 20); out.small = document.activeElement === ta;
    swipe(ta, 0, 140); out.inField = document.activeElement === ta;
    swipe(row, 10, 140); out.down = document.activeElement !== ta;
    $('#kbi').focus(); swipe(row, -6, 90); out.input = document.activeElement !== $('#kbi');
    swipe(row, 0, 140); out.nothing = document.activeElement === document.body;   // nothing focused: nothing to do
    box.remove();
    return out;
  });
  check('a swipe down over the page puts the keyboard away', r.down && r.input, JSON.stringify(r));
  check('  a swipe up or sideways does not, and nor does a short one', r.up && r.side && r.small, JSON.stringify(r));
  check('  nor does tapping an emoji', r.tap, JSON.stringify(r));
  check('  nor does a drag inside the box being typed in', r.inField, JSON.stringify(r));
});
await withNative(SIGNED_IN, async page => {
  await page.waitForTimeout(800);
  await page.evaluate(() => enablePush()); await page.waitForTimeout(300);
  check('on Android the token is an FCM one', (await page.evaluate(() => self.__pushsubs || [])).some(x => x.endpoint === 'fcm:tok123'));
  await page.evaluate(() => openCam('post')); await page.waitForTimeout(150);
  check('  and a camera turned off in Settings says how to turn it back on', /can't use the camera/.test(await page.innerText('#dlg'))
    && /Permissions/.test(await page.innerText('#dlg')));
}, 'android', { camera: 'denied' });

// The library failing to arrive is what a blank page used to look like from the outside.
await withPage(null, async page => {
  await page.route(LIB, r => r.abort());
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(400);
  check('a missing library says so instead of showing nothing',
    /Something went wrong/.test(await page.innerHTML('#app')) && /Reload/.test(await page.innerHTML('#app'))
    && !/supabase|library/i.test(await page.innerText('#app')));
});

// And the real vendored library has to actually work, with Supabase unreachable.
await withPage(null, async page => {
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.route('**supabase.co**', r => r.abort());
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const html = await page.innerHTML('#app');
  check('the vendored library boots the page', !html.includes('could not start') && html.trim().length > 50);
  check('  with no uncaught errors', errs.length === 0, errs.join(' | '));
});

// ---- Your numbers: thirty days as squares, shaded by how much got done, each one a way in.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  // Going to the profile reloads, so the history is put in after it, then Your numbers opened.
  await page.evaluate(() => go('profile')); await page.waitForTimeout(700);
  await page.evaluate(() => { const d = n => { const x = new Date(); x.setDate(x.getDate() - n); return x.toLocaleDateString('en-CA'); };
    // Two days back half done, three days back a quarter; today is the stub's full fifty.
    S.totals.push({g: 1, u: 'u1', d: d(2), m: 'pushups', n: 25}, {g: 1, u: 'u1', d: d(3), m: 'pushups', n: 12});
    openSub('stats'); }); await page.waitForTimeout(500);
  const g = await page.evaluate(() => { const cells = [...document.querySelectorAll('#app .heat button')];
    const cs = getComputedStyle(cells[0]), grid = $('#app .heat').getBoundingClientRect(), line = $('#app .hline').getBoundingClientRect();
    return {n: cells.length, cols: getComputedStyle($('#app .heat')).gridTemplateColumns.split(' ').length, radius: cs.borderRadius,
      square: Math.abs(cells[0].getBoundingClientRect().width - cells[0].getBoundingClientRect().height) < 1,
      steps: cells.map(c => c.className.match(/s(\d)/)[1]).join(''), now: cells.findIndex(c => c.classList.contains('now')),
      nowRing: getComputedStyle(cells.at(-1)).boxShadow !== 'none', doneBg: getComputedStyle(cells.at(-1)).backgroundImage,
      legend: [...document.querySelectorAll('#app .hlegend span')].map(x => x.textContent.trim()).join(' · '),
      line: $('#app .hline').textContent, lineLeft: Math.round(line.left), gridLeft: Math.round(grid.left)}; });
  check('Your numbers draws the last thirty days as squares, ten across, with 6px corners', g.n === 30 && g.cols === 10 && g.square && g.radius === '6px', JSON.stringify(g));
  check('  shaded by how much got done: today done, two days back most, three days back some', g.steps.slice(-4) === '1203' && g.steps.slice(0, 26) === '0'.repeat(26), g.steps);
  check('  done is the app\'s green gradient', /linear-gradient/.test(g.doneBg), g.doneBg);
  check('  today outlined so it can be found', g.now === 29 && g.nowRing);
  check('  a legend under it: nothing · some · most · done', g.legend === 'nothing · some · most · done', g.legend);
  check('  and the line says how many full days, lined up with the grid', g.line === '1 full day of the last 30' && g.lineLeft === g.gridLeft, JSON.stringify(g));
  await page.locator('#app .heat button').nth(29).click(); await page.waitForTimeout(700);
  const day = await page.evaluate(() => ({kind: S.sub && S.sub.kind, posts: [...document.querySelectorAll('#app .post')].map(p => p.dataset.post).join(),
    mine: [...document.querySelectorAll('#app .post')].every(p => (S.posts.find(x => x.id === +p.dataset.post) || {}).userId === 'u1')}));
  check('  tapping today opens it: your own posts that day, drawn as the feed draws them', day.kind === 'myday' && day.posts === '1' && day.mine, JSON.stringify(day));
  check('    with a way back to Your numbers', await page.locator('#app button.back:has-text("Your numbers")').count() === 1);
  await page.locator('#app button.back:has-text("Your numbers")').click(); await page.waitForTimeout(400);
  await page.locator('#app .heat button').nth(10).click(); await page.waitForTimeout(700);
  check('  and a day with nothing in it says so', /Nothing posted this day/.test(await page.innerText('#app')));
});
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { setTheme('dark'); go('profile'); openSub('stats'); }); await page.waitForTimeout(500);
  check('  in dark mode the shades come from the dark theme', await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--heat1').trim() === '#163626'));
});
// The profile's Stats button: room above it, and as wide as the boxes.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => go('profile')); await page.waitForTimeout(500);
  const r = await page.evaluate(() => { const st = $('#app .pf .stats').getBoundingClientRect(), b = [...document.querySelectorAll('#app .pf button')].find(x => x.textContent.trim() === 'Stats').getBoundingClientRect();
    return {gap: Math.round(b.top - st.bottom), w: Math.round(b.width), sw: Math.round(st.width), left: Math.round(b.left - st.left)}; });
  check('the profile\'s Stats button sits 14px under the boxes, the same width as them', r.gap === 14 && r.w === r.sw && r.left === 0, JSON.stringify(r));
});
// The feed's gradient bars are thin and straight again.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const b = await page.evaluate(() => { const st = el => el && getComputedStyle(el); const mini = st(document.querySelector('.mini i'));
    const p = document.createElement('i'); p.className = 'prog'; document.body.append(p); const prog = st(p);
    const t = document.createElement('div'); t.className = 'tr'; t.innerHTML = '<i></i>'; document.body.append(t);
    return {mini: mini && `${mini.height} ${mini.borderRadius}`, tr: `${st(t).height} ${st(t).borderRadius} ${st(t.firstChild).borderRadius}`,
      prog: `${prog.height} ${prog.borderRadius}`, grad: /linear-gradient/.test(mini.backgroundImage)}; });
  check('the feed\'s bars are thin and square-ended again, gradient kept', b.mini === '2px 0px' && b.tr === '3px 0px 0px' && b.prog === '3px 0px' && b.grad, JSON.stringify(b));
});

// ---- stories, camera first
// The story circle is the camera: TEXT · VIDEO · PHOTO along the bottom, the gallery where
// Upload was, front-and-back up top for a picture, and a pill saying what it is.
await withPage({ ...NO_WHEEL }, async (page, alerts) => {
  await settle(page);
  await camSpy(page);                    // two cameras, as a phone has, so flip and front-and-back have something to switch
  await page.evaluate(() => localStorage.removeItem('quota.storyMode'));
  await page.locator('.stories .s.me').click();
  await page.waitForFunction(() => $('#cam').open && CAM.step === 'ready', null, {timeout: 8000}).catch(() => {});
  const cam = await page.evaluate(() => ({open: $('#cam').open, for: CAM.for, mode: CAM.mode, dlg: $('#dlg').open,
    modes: [...document.querySelectorAll('#cammodes button')].filter(b => !b.hidden).map(b => b.textContent.trim().toUpperCase()).join(' · '),
    pill: $('#campill').hidden ? '' : $('#campill').textContent, gal: !$('#camgal').hidden,
    galLeft: $('#camgal').getBoundingClientRect().left < innerWidth / 3, flip: !$('#camflip').hidden,
    dualTop: !!$('#camdual').closest('.camtop'), dualShown: !$('#camdual').hidden}));
  check('tapping your story circle opens the camera straight away, with no sheet first', cam.open && cam.for === 'story' && !cam.dlg, JSON.stringify(cam));
  check('  on VIDEO, with TEXT · VIDEO · PHOTO along the bottom', cam.mode === 'video' && cam.modes === 'TEXT · VIDEO · PHOTO', JSON.stringify(cam));
  check('  a pill saying "Your story · 10s"', cam.pill === 'Your story · 10s', cam.pill);
  check('  the gallery bottom left, and flip still there', cam.gal && cam.galLeft && cam.flip, JSON.stringify(cam));
  check('  front-and-back up in the top bar, and not for a clip', cam.dualTop && !cam.dualShown, JSON.stringify(cam));
  await page.locator('#cammodes button[data-m=photo]').click();
  await page.waitForFunction(() => CAM.step === 'ready' && CAM.mode === 'photo', null, {timeout: 8000}).catch(() => {});
  check('  PHOTO shows front-and-back beside the flash and the timer', await page.evaluate(() => !$('#camdual').hidden && $('#camdual').nextElementSibling === $('#camflash')));
  await page.evaluate(() => camClose()); await page.waitForTimeout(300);
  await page.evaluate(() => storyCam());
  await page.waitForFunction(() => $('#cam').open && CAM.step === 'ready', null, {timeout: 8000}).catch(() => {});
  check('  and the next story opens on the mode last used', await page.evaluate(() => CAM.mode) === 'photo');
  // Swiping goes along the row; past VIDEO to the right is TEXT, which is the card editor.
  const swipe = async dx => { const b = await page.locator('#camview').boundingBox(), y = b.y + b.height / 2, x = b.x + b.width / 2;
    await page.mouse.move(x - dx / 2, y); await page.mouse.down(); await page.mouse.move(x + dx / 2, y, {steps: 5}); await page.mouse.up(); };
  await swipe(200);
  await page.waitForFunction(() => CAM.step === 'ready' && CAM.mode === 'video', null, {timeout: 8000}).catch(() => {});
  check('  a swipe right goes from PHOTO to VIDEO', await page.evaluate(() => CAM.mode) === 'video');
  await swipe(200); await page.waitForTimeout(400);
  check('  and another to TEXT, which closes the camera on a blank text card',
    await page.evaluate(() => !$('#cam').open && !!S.draft && S.draft.kind === 'text' && S.draft.body === '') && await page.locator('#make').isVisible());
  await page.locator('#make .x').click(); await page.waitForTimeout(300);
  check('    whose ✕ closes it, with no camera behind it', await page.evaluate(() => !S.draft && !$('#cam').open));

  // The gallery is what Upload was: the phone's own picker, then the same editor.
  await page.evaluate(() => storyCam());
  await page.waitForFunction(() => $('#cam').open && CAM.step === 'ready', null, {timeout: 8000}).catch(() => {});
  const [fc] = await Promise.all([page.waitForEvent('filechooser', {timeout: 4000}).catch(() => null), page.locator('#camgal').click()]);
  check('  the gallery button puts the camera away and opens the phone\'s picker', !!fc && await page.evaluate(() => !$('#cam').open));
  const c = await page.evaluate(async () => { const cv = document.createElement('canvas'); cv.width = 90; cv.height = 160;
    cv.getContext('2d').fillRect(0, 0, 90, 160); return [...new Uint8Array(await (await new Promise(r => cv.toBlob(r, 'image/jpeg'))).arrayBuffer())]; });
  if (fc) await fc.setFiles({ name: 'p.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(c) });
  await page.waitForFunction(() => S.draft && S.draft.kind === 'photo', null, {timeout: 5000}).catch(() => {});
  check('    and a picture from it lands in the story editor', await page.evaluate(() => !!S.draft && S.draft.kind === 'photo') && await page.locator('#make').isVisible());
  // ✕ on a picture or a clip asks first: save it as a draft, delete it, or keep editing.
  await page.locator('#make .x').click();
  await page.waitForTimeout(300);
  check('  ✕ on a photo story asks before it goes', alerts.some(a => /^Delete this story\?/.test(a)) && await page.evaluate(() => !!S.draft), alerts.join(' | '));
  await page.evaluate(() => { self.__realAsk = true; });
  await page.locator('#make .x').click();
  await page.waitForTimeout(300);
  await page.locator('#ask .col button', { hasText: 'Delete story' }).click();
  await page.evaluate(() => { self.__realAsk = false; });
  await page.waitForTimeout(300);
  check('    and Delete story closes it, kept nowhere', await page.evaluate(() => !S.draft && !$('#cam').open && !DRAFTS.length));
});
// The gallery's clips still have to be ten seconds or less.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await page.evaluate(async () => { self.clipSecs = async () => 14; await storyFrom(new File([new Uint8Array(2048)], 'long.mp4', {type: 'video/mp4'})); });
  await page.waitForTimeout(200);
  check('a clip from the gallery longer than ten seconds is turned away', alerts.some(a => /A story can be 10/.test(a)) && await page.evaluate(() => !S.draft), alerts.join(' | '));
});
// The proof camera keeps its own layout: front-and-back beside the shutter, no gallery, no Text.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await camSpy(page);
  await page.evaluate(() => { localStorage.setItem('quota.storyMode', 'photo'); startPost(1); });
  await page.waitForFunction(() => $('#cam').open && CAM.step === 'ready', null, {timeout: 8000}).catch(() => {});
  const p = await page.evaluate(() => ({mode: CAM.mode, inRow: !!$('#camdual').closest('.camrow'), gal: $('#camgal').hidden,
    text: document.querySelector('#cammodes [data-m=text]').hidden, pill: $('#campill').textContent}));
  check('the proof camera keeps front-and-back beside the shutter, with no gallery and no Text', p.mode === 'video' && p.inRow && p.gal && p.text, JSON.stringify(p));
  check('  and its pill is still the group', /^Mornings · /.test(p.pill), p.pill);
  await page.evaluate(() => camClose());
});
// Where Quota's camera cannot run, the old sheet is still there, so Text and Upload are too.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: undefined}); storyCam(); });
  await page.waitForTimeout(300);
  const d = await page.locator('#dlg').innerText().catch(() => '');
  check('without Quota\'s camera the story circle falls back to the sheet', /New story/.test(d) && /Text/.test(d) && /Upload/.test(d), d);
});

// ---- how often (v60), and the simpler screens built with it
// A week shows its seven days under the number, filled on the days the quota was hit.
await withPage({ ...NO_WHEEL, schedule: 'weekly', perWeek: 3 }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  const hdr = await page.locator('#app .hdr').innerText();
  check('a weekly group counts its streak in weeks', /week streak/i.test(hdr) && !/day streak/i.test(hdr), hdr);
  check('  says how this week is going', /This week · 1 of 3/.test(hdr), hdr);
  check('  with seven day dots, filled on the days the quota was hit',
    await page.locator('#app .hdr .wdots i').count() === 7 && await page.locator('#app .hdr .wdots i.on').count() === 1);
  check('  and no monthly pass, which is only for days', !/pass left|pass used/i.test(hdr), hdr);
  const crew = await page.locator('#app .crew').innerText();
  check('  its crew list counts weeks too', /1\/3 this week/.test(crew) && /weeks?\b/i.test(crew), crew);
  check('  and its quota says it is a day\'s, three days a week', /50 pushups \/ day/.test(await page.innerText('#app')) && /3 days a week/.test(await page.innerText('#app')));
});
// A month is a total, with a bar towards it.
await withPage({ ...NO_WHEEL, schedule: 'monthly', quotas: [{ metric: 'pushups', target: 200 }] }, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  const hdr = await page.locator('#app .hdr').innerText();
  check('a monthly group counts its streak in months', /month streak/i.test(hdr), hdr);
  check('  with a progress bar towards the month\'s total', /50 of 200 pushups this month/.test(hdr)
    && await page.locator('#app .hdr .pbar i').evaluate(el => el.style.getPropertyValue('--w')) === '25.0%', hdr);
  check('  and its crew row shows the total so far', /50\/200 pushups/.test(await page.locator('#app .crew').innerText()));
  check('  and nobody is told they "haven\'t posted" today, only this month', !/haven't posted —/.test(await page.innerText('#app'))
    && /this month/.test(await page.locator('#app .missline').innerText()), await page.locator('#app .missline').innerText());
});
// The home screen: the day streak stays the big number, and every week, month or year gets a chip.
await withPage({ ...NO_WHEEL, schedule: 'weekly', perWeek: 3, extraGroups: [{ id: 2, name: 'Readers', quotas: [{ metric: 'pages', target: 10 }] }] }, async page => {
  await settle(page);
  const big = await page.locator('#app .hdr .big').innerText();
  check('the home screen\'s number is still the day streak', /day streak/i.test(big), big);
  const chips = await page.locator('#app .hdr .schips button').allInnerTexts();
  check('  with a chip for the weekly group under it', chips.length === 1 && /weeks? · Mornings/.test(chips[0]), chips.join(' | '));
  await page.locator('#app .hdr .schips button').click(); await page.waitForTimeout(400);
  check('    and tapping it opens that group', await page.evaluate(() => S.open === 1));
});
await withPage({ ...NO_WHEEL, schedule: 'weekly', perWeek: 3 }, async page => {
  await settle(page);
  check('with only a weekly group, the big number still counts days',
    /day streak/i.test(await page.locator('#app .hdr .big').innerText()), await page.locator('#app .hdr .big').innerText());
  check('  and the week streak is on its chip', /weeks? · Mornings/.test((await page.locator('#app .hdr .schips button').allInnerTexts()).join()));
});

// The big number is one run across every group: Mornings done yesterday, Readers done today,
// and neither of them both days, is a 2 day streak. Everything that shows it agrees.
await withPage({ ...NO_WHEEL, extraGroups: [{ id: 2, name: 'Readers', quotas: [{ metric: 'pages', target: 10 }] }] }, async page => {
  await settle(page);
  const set = days => page.evaluate(days => {
    const d = i => { const x = new Date(); x.setDate(x.getDate() - i); return x.toLocaleDateString('en-CA'); };
    try { localStorage.milestone = '1000'; } catch (e) {}
    S.totals = S.totals.filter(t => t.u !== 'u1');
    for (const [g, i] of days) S.totals.push(g === 1 ? {g: 1, u: 'u1', d: d(i), m: 'pushups', n: 50} : {g: 2, u: 'u1', d: d(i), m: 'pages', n: 10});
    render();
    return {head: headStreak(me().id), own: myGroups().map(g => streak(g, me().id)), stage: document.documentElement.dataset.stage,
      want: String(stageOf(2)), phone: todayForPhone()};
  }, days);
  const r = await set([[1, 1], [2, 0]]);
  await page.waitForTimeout(200);
  const big = await page.locator('#app .hdr .big').innerText();
  check('finishing one group yesterday and the other today is a 2 day streak', r.head.n === 2 && /^2\b/.test(big.trim()), big);
  check('  said as a day streak across all groups', /day streak · all groups/.test(big), big);
  check('  while each group keeps its own streak of 1', r.own.join() === '1,1', JSON.stringify(r.own));
  check('  the colours follow it', r.stage === r.want, JSON.stringify(r));
  check('  and the widget is told 2 days, done today', r.phone.streak === 2 && r.phone.unit === 'day' && r.phone.done === true, JSON.stringify(r.phone));
  // The tab drawn as it is, not through go(), which loads again and would put the stand-in's
  // own history back in place of this one.
  await page.evaluate(() => { S.tab = 'profile'; render(); }); await page.waitForTimeout(300);
  const stat = (await page.locator('.pf .stats div').first().innerText()).replace(/\s+/g, ' ');
  check('  and the profile says the same', /^2 current streak/i.test(stat), stat);
  await page.evaluate(() => { S.tab = 'feed'; render(); }); await page.waitForTimeout(200);

  // Today not done yet: still 2, and the widget says not done.
  const y = await set([[1, 2], [2, 1]]);
  check('a run with today still to do is not broken by it', y.head.n === 2 && y.head.done === false && y.phone.done === false, JSON.stringify(y.head));
  // Days nothing was done in either group end it. Five of them, because each group's pass
  // covers one a month, and five in a row cannot all be covered even across a month's end.
  const gap = await set([[1, 7], [2, 6], [1, 0]]);
  check('days both groups expected and neither got end the run', gap.head.n === 1 && gap.head.best >= 2, JSON.stringify(gap.head));
});

// + is the camera. The group it is for is chosen, and shown on a pill.
await withPage({ ...NO_WHEEL, quotas: [{ metric: 'pushups', target: 80 }] }, async (page, alerts) => {
  await settle(page);
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const cam = await page.evaluate(() => ({open: $('#cam').open, dlg: $('#dlg').open, for: CAM.for, pill: $('#campill').hidden ? '' : $('#campill').textContent,
    modes: !$('#cammodes').hidden, timer: !!$('#camtimer'), flip: !!$('#camflip'), dual: !!$('#camdual')}));
  check('+ opens Quota\'s camera straight away, with no form first', cam.open && !cam.dlg && cam.for === 'post', JSON.stringify(cam));
  check('  with its video and photo switch, timer, front-and-back and flip', cam.modes && cam.timer && cam.flip && cam.dual, JSON.stringify(cam));
  check('  and a pill saying which group it is for', cam.pill === 'Mornings · 80 pushups', cam.pill);
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'c.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(4096, 1) });
  await page.waitForFunction(() => $('#dlg').open, null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  const post = await page.evaluate(() => ({amount: $('#dlg form').amount.value, hint: $('#amthint').textContent, take: !!document.querySelector('#takeprev video'),
    retake: ($('#recbtn') || {}).textContent, photo: $('#photobtn') && !$('#photobtn').hidden}));
  check('  after the shot, one Post screen, with the take on it', post.take, JSON.stringify(post));
  check('    and a Retake link where the buttons were', post.retake === 'Retake' && !post.photo, JSON.stringify(post));
  check('    How many is filled in with what is left today', post.amount === '30' && post.hint === 'Done for today after this', JSON.stringify(post));
  await page.locator('#dlg .howmany button[aria-label="One more"]').click();
  check('    and + and − change it', await page.evaluate(() => $('#dlg form').amount.value) === '31');
  check('  no Cancel button, an ✕ instead, and Draft and Post sharing the width of the sheet, Post the bigger',
    await page.locator('#dlg button:has-text("Cancel")').count() === 0 && await page.locator('#dlg .dlgx').count() === 1
    && await page.evaluate(() => { const b = $('#dlg .postbtn').getBoundingClientRect(), d = $('#dlg .draftbtn').getBoundingClientRect(), f = $('#dlg form').getBoundingClientRect();
      return Math.abs(b.top - d.top) < 2 && d.left < b.left && b.width > d.width && b.right - d.left >= f.width - 1; }));
  check('  no group dropdown, and no "also post to" list', await page.locator('#dlg select[name=group]').count() === 0
    && !/Also post to/i.test(await page.locator('#dlg').innerText()));
  check('  with only one group, no picker at all, and no Counts for row', await page.locator('#dlg #gpick, #dlg .gpill').count() === 0
    && /Mornings · 80 pushups/.test(await page.locator('#dlg .postfor').innerText()) && !/Counts for/.test(await page.locator('#dlg').innerText()));
  check('  one metric, so no metric picker', await page.locator('#dlg select[name=metric]').count() === 0
    && await page.evaluate(() => $('#dlg form').metric.value) === 'pushups');
  check('  and nothing said about the file\'s size when it fits', await page.locator('#vsize').isHidden()
    && !/up to \d+ MB|recorded now/i.test(await page.locator('#dlg').innerText()));
  check('  "Also show this on my profile" waits under More', await page.locator('#dlg details.pmore input[name=onprofile]').count() === 1
    && !(await page.locator('#dlg details.pmore').evaluate(d => d.open)) && await page.locator('#dlg input[name=onprofile]').isHidden());
  await page.locator('#dlg details.pmore summary').click();
  check('    and More shows it', await page.locator('#dlg input[name=onprofile]').isVisible());
  check('  a caption is optional', await page.locator('#dlg textarea[name=caption]').getAttribute('placeholder') === 'Add a caption'
    && !(await page.locator('#dlg textarea[name=caption]').evaluate(t => t.required)));
  await page.locator('#dlg button.postbtn').click();
  await page.waitForFunction(() => self.__posts.length >= 1, null, {timeout: 8000}).catch(() => {});
  const sent = await page.evaluate(() => self.__posts.at(-1));
  check('  and Post sends it', sent && sent.amount === 31 && sent.group_id === 1 && sent.metric === 'pushups', JSON.stringify(sent));
  check('  with nothing said along the way', alerts.length === 0, alerts.join(' | '));
});
// The camera's pill opens the same list as the Post screen's, and the Post screen follows it.
await withPage({ ...NO_WHEEL, extraGroups: [{ id: 3, name: 'Readers', quotas: [{ metric: 'pages', target: 20 }] }] }, async page => {
  await settle(page);
  await page.evaluate(() => startPost(1)); await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  await page.waitForFunction(() => !$('#campill').disabled, null, { timeout: 4000 }).catch(() => {});
  await page.locator('#campill').click();
  const rows = await page.locator('#camgpick .gprow').allInnerTexts();
  check('tapping the camera\'s pill opens the group list under it', await page.locator('#camgpick').isVisible()
    && rows.length === 2 && /Mornings/.test(rows[0]) && /Readers\s+20 pages a day/.test(rows[1])
    && await page.evaluate(() => postFor === 1 && $('#campill').getAttribute('aria-expanded') === 'true'), rows.join(' | '));
  await page.locator('#camgpick .gprow:has-text("Readers")').click();
  check('  and a group with a different exercise moves the take there', await page.locator('#camgpick').isHidden()
    && await page.locator('#campill').innerText() === 'Readers · 20 pages' && await page.evaluate(() => postFor === 3));
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'c.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(2048, 1) });
  await page.waitForFunction(() => $('#dlg').open, null, { timeout: 4000 }).catch(() => {});
  check('  and the Post screen is for that group', /Readers/.test(await page.locator('#dlg .postfor').innerText())
    && await page.evaluate(() => $('#dlg form').amount.value) === '20');
  await page.locator('#dlg textarea[name=caption]').fill('kept');
  await page.locator('#dlg .gpill').click();
  await page.locator('#gplist .gprow:has-text("Mornings")').click(); await page.waitForTimeout(200);
  check('  switching group on the Post screen keeps the take, and what was typed', /Mornings/.test(await page.locator('#dlg .postfor').innerText())
    && await page.evaluate(() => !!recorded && !!document.querySelector('#takeprev img') && $('#dlg form').caption.value === 'kept'));
  check('    with How many and its hint redone for it', await page.evaluate(() => $('#dlg form').metric.value === 'pushups' && $('#amtlabel').textContent === 'How many pushups' && $('#amthint').textContent === 'Already done for today'));
});
// The default group is the first that still needs something; the wheel still comes first.
await withPage({ ...NO_WHEEL, extraGroups: [{ id: 3, name: 'Readers', quotas: [{ metric: 'pages', target: 20 }] }] }, async page => {
  await settle(page);
  check('the camera is for the first group that has not hit its quota today', await page.evaluate(() => postTarget().id) === 3);
});
// One group picker: the pill names where the post is going, and its list ticks more of them.
await withPage({ ...MULTI, extraGroups: [...MULTI.extraGroups, { id: 6, name: 'Spinners', quotas: [{ metric: 'pushups', target: 10 }] }],
  wheel: true, wheelGroup: 6 }, async page => {
  await settle(page);
  await page.evaluate(() => submitDlg(1)); await page.waitForTimeout(200);
  check('there is no Counts for row any more', await page.locator('#dlg .cfor, #dlg .cchip, #alsobox').count() === 0 && !/Counts for/.test(await page.locator('#dlg').innerText()));
  const pill = page.locator('#dlg .gpill');
  check('the pill names the group and its goal, with a chevron pointing down', (await pill.innerText()).trim() === 'Mornings · 50 pushups'
    && await pill.getAttribute('aria-expanded') === 'false' && await page.locator('#gplist').isHidden()
    && await page.evaluate(() => getComputedStyle($('#dlg .gpill .chev')).transform === 'none'));
  await pill.click();
  const rows = await page.locator('#gplist .gprow').evaluateAll(rs => rs.map(r => ({name: r.querySelector('b').textContent, goal: r.querySelector('em').textContent,
    box: !!r.querySelector('.gtick'), on: !!r.querySelector('input:checked'), dis: !!r.querySelector('input:disabled') || r.classList.contains('off'),
    nameColor: getComputedStyle(r.querySelector('b')).color, goalColor: getComputedStyle(r.querySelector('em')).color})));
  check('  tapping it opens a list under it, not a new sheet, with the chevron pointing up', await page.locator('#gplist').isVisible()
    && await pill.getAttribute('aria-expanded') === 'true' && await page.evaluate(() => getComputedStyle($('#dlg .gpill .chev')).transform !== 'none'
    && $('#gplist').getBoundingClientRect().top >= $('#dlg .gpill').getBoundingClientRect().bottom), JSON.stringify(rows));
  check('  every group, each with its goal in a line below its name and a tick box', rows.map(r => r.name).join() === 'Mornings,Push Club,Readers,Strong,Spinners'
    && rows.every(r => r.box) && rows[1].goal === '100 Push-ups a day' && rows[2].goal === '20 pages a day' && rows[0].nameColor !== rows[0].goalColor, JSON.stringify(rows));
  check('  the first already ticked, and free to be unticked like the rest', rows[0].on && !rows[0].dis);
  check('  one with its wheel still to spin says so, and cannot be ticked', rows[4].goal === 'Spin its wheel first' && rows[4].dis && await page.locator('#gplist .gprow.off input').count() === 0, JSON.stringify(rows[4]));
  const box = async n => page.locator('#gplist .gprow').nth(n).boundingBox();
  check('  rows all the same height, none stretched', new Set((await Promise.all([0, 1, 2, 3, 4].map(box))).map(b => Math.round(b.height))).size === 1);
  await page.locator('#gplist .gprow:has-text("Push Club")').click();
  check('  ticking a group with the same exercise adds it, and the pill says so', await page.locator('#gplist input[value="2"]').isChecked()
    && (await pill.innerText()).trim() === 'Mornings + Push Club · 50 pushups');
  await page.locator('#gplist .gprow:has-text("Strong")').click();
  check('    and past two it counts the rest', (await pill.innerText()).trim() === 'Mornings + 2 more · 50 pushups', await pill.innerText());
  await pill.click();
  check('  tapping the pill again closes the list', await page.locator('#gplist').isHidden() && await pill.getAttribute('aria-expanded') === 'false');
  await pill.click(); await page.locator('#dlg h2').click();
  check('  and so does tapping anywhere else', await page.locator('#gplist').isHidden());
  check('  what is ticked goes as "also", the way addPost reads it', await page.evaluate(() => new FormData($('#dlg form')).getAll('also').join()) === '2,4');
});
// Any group can be unticked, the first too. The next one ticked takes the post over; with
// none ticked the pill says so, and Post opens the list rather than posting nowhere.
await withPage(MULTI, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { recorded = new File([new Uint8Array(4096)], 'c.mp4', {type: 'video/mp4'}); submitDlg(1, 1); });
  await page.waitForTimeout(200);
  await page.locator('#dlg input[name=amount]').fill('33');
  await page.locator('#dlg textarea[name=caption]').fill('hold');
  const pill = page.locator('#dlg .gpill');
  await pill.click();
  await page.locator('#gplist .gprow:has-text("Push Club")').click();
  await page.locator('#gplist .gprow.main').click(); await page.waitForTimeout(200);
  const over = await page.evaluate(() => ({postFor, pill: $('#dlg .gpill').innerText.trim(), open: !$('#gplist').hidden,
    ticked: [...document.querySelectorAll('#gplist input:checked')].map(i => i.closest('.gprow').querySelector('b').textContent).join(),
    amount: $('#dlg form').amount.value, caption: $('#dlg form').caption.value, take: !!recorded}));
  check('unticking the first group hands the post to the next one ticked', over.postFor === 2 && over.pill === 'Push Club · 100 Push-ups'
    && over.ticked === 'Push Club' && over.open, JSON.stringify(over));
  check('  keeping the take, the number and the caption', over.take && over.amount === '33' && over.caption === 'hold', JSON.stringify(over));
  await page.locator('#gplist .gprow.main').click(); await page.waitForTimeout(150);
  check('  and the last one can be unticked too: the pill says "Pick a group"', (await pill.innerText()).trim() === 'Pick a group'
    && await page.locator('#gplist input:checked').count() === 0);
  const n = await page.evaluate(() => self.__posts.length);
  await page.locator('#dlg button.postbtn').click(); await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({posts: self.__posts.length, open: $('#dlg').open, why: !$('#gpwhy').hidden && $('#gpwhy').textContent,
    list: !$('#gplist').hidden, amount: $('#dlg form').amount.value, caption: $('#dlg form').caption.value, take: !!recorded && !!$('#takeprev video')}));
  check('  then Post posts nothing, and opens the list with "Pick a group to post to" over it', after.posts === n && after.open && after.list
    && after.why === 'Pick a group to post to', JSON.stringify(after));
  check('    with the clip, the number and the caption all still there', after.take && after.amount === '33' && after.caption === 'hold', JSON.stringify(after));
  check('    the line above the list', await page.evaluate(() => $('#gpwhy').getBoundingClientRect().bottom <= $('#gplist').getBoundingClientRect().top));
  await page.locator('#gplist .gprow:has-text("Mornings")').click(); await page.waitForTimeout(200);
  const back = await page.evaluate(() => ({postFor, pill: $('#dlg .gpill').innerText.trim(), amount: $('#dlg form').amount.value,
    caption: $('#dlg form').caption.value, take: !!recorded}));
  check('  ticking one again makes it the post\'s, with everything kept', back.postFor === 1 && back.pill === 'Mornings · 50 pushups'
    && back.amount === '33' && back.caption === 'hold' && back.take, JSON.stringify(back));
  await page.locator('#dlg button.postbtn').click();
  await page.waitForFunction(k => self.__posts.length > k, n, {timeout: 8000}).catch(() => {});
  const sent = await page.evaluate(() => self.__posts.at(-1));
  check('    and Post sends it there', sent && sent.group_id === 1 && sent.amount === 33 && sent.caption === 'hold', JSON.stringify(sent));
  check('  with nothing said along the way', alerts.length === 0, alerts.join(' | '));
});
// The camera's list too, and the camera carries on while nothing is ticked.
await withPage(MULTI, async page => {
  await settle(page);
  await page.evaluate(() => startPost(1)); await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  await page.waitForFunction(() => !$('#campill').disabled, null, { timeout: 4000 }).catch(() => {});
  await page.locator('#campill').click();
  await page.locator('#camgpick .gprow:has-text("Strong")').click();
  await page.locator('#camgpick .gprow.main').click(); await page.waitForTimeout(150);
  check('the camera\'s list lets the first group go too, handing over to the next one ticked', await page.evaluate(() => postFor) === 4
    && /^Strong · /.test(await page.locator('#campill').innerText()) && await page.locator('#camgpick').isVisible());
  await page.locator('#camgpick .gprow.main').click(); await page.waitForTimeout(150);
  const cam = await page.evaluate(() => ({pill: $('#campill').innerText.trim(), ticked: document.querySelectorAll('#camgpick input:checked').length,
    go: !$('#camgo').disabled, open: $('#cam').open, step: CAM.step}));
  check('  and with none ticked it reads "Pick a group" and the camera keeps going', cam.pill === 'Pick a group' && cam.ticked === 0
    && cam.open && cam.go && cam.step === 'ready', JSON.stringify(cam));
  await page.locator('#camgpick .gprow:has-text("Push Club")').click(); await page.waitForTimeout(150);
  check('  and tapping a group after that makes it the post\'s', await page.evaluate(() => postFor) === 2
    && (await page.locator('#campill').innerText()).trim() === 'Push Club · 100 Push-ups');
  await page.evaluate(() => camClose());
});
// A clip that has been posted is gone: the next + is a new post, so it opens the camera.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await submitProof(page);
  await page.waitForFunction(() => self.__posts.length >= 1 && !posting, null, {timeout: 8000}).catch(() => {});
  check('posting a clip lets go of it', await page.evaluate(() => !recorded && !camAt && !document.querySelector('#takeprev video')));
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  check('  so the next + opens the camera, fresh', await page.evaluate(() => $('#cam').open && CAM.for === 'post' && !recorded));
  await page.evaluate(() => camClose()); await page.waitForTimeout(300);
  await page.evaluate(() => submitDlg(1)); await page.waitForTimeout(500);
  check('  and the Post screen has no take on it', await page.evaluate(() => !recorded && $('#takeprev').hidden && $('#recbtn').textContent === 'Record'));
  check('  with nothing said about it', alerts.length === 0, alerts.join(' | '));
});
// A save of the form still waiting on its timer does not put a posted clip back.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { recorded = new File([new Uint8Array(4096)], 'c.mp4', {type: 'video/mp4'}); keepTake(recorded); submitDlg(1, 1); });
  await page.waitForTimeout(300);
  await page.locator('#dlg textarea[name=caption]').fill('quick');      // starts the 300ms save
  await page.locator('#dlg button.postbtn').click();
  await page.waitForFunction(() => self.__posts.length >= 1 && !posting, null, {timeout: 8000}).catch(() => {});
  await page.waitForTimeout(600);
  check('  and a save of the form that was still waiting does not bring it back', await page.evaluate(async () => !recorded && !(await keptTake())));
});
await withPage({ ...MULTI, extraGroups: [...MULTI.extraGroups, { id: 5, name: 'Two things', quotas: [{ metric: 'pushups', target: 10 }, { metric: 'squats', target: 10 }] }] }, async page => {
  await settle(page);
  await page.evaluate(() => submitDlg(5)); await page.waitForTimeout(200);
  check('a group that tracks two things gets a metric picker', await page.locator('#dlg select[name=metric] option').count() === 2);
});
// A month's total is not a day's work, so How many is left for you, with what is still to go.
await withPage({ ...NO_WHEEL, schedule: 'monthly', quotas: [{ metric: 'pushups', target: 200 }] }, async page => {
  await settle(page);
  await page.evaluate(() => submitDlg(1)); await page.waitForTimeout(200);
  const v = await page.evaluate(() => ({amount: $('#dlg form').amount.value, hint: $('#amthint').textContent}));
  check('a monthly group leaves How many blank, and says what is left this month', v.amount === '' && v.hint === '150 pushups left this month', JSON.stringify(v));
});

// ---- a post of 0 (schema v61). It goes up like any other post, with its proof and its
// caption, says 0, and adds nothing: whatever a day, a month or a streak was, it still is.
const zeroState = () => { const g = S.groups[0], u = me().id;
  return {done: doneIn(g, u, g.quotas[0].metric), hit: hit(g, u), streak: streak(g, u), best: best(g, u), crew: groupRun(g).n,
    chips: progressChips(g, u).map(c => c.t).join(), posted: postedIn(g)}; };
async function postZero(page, caption = '') {
  await openForm(page);
  await page.locator('#dlg input[name=amount]').fill('0');
  if (caption) await page.locator('#dlg textarea[name=caption]').fill(caption);
  await giveTake(page, { name: 'zero.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048, 5) });
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => self.__posts.length >= 1 && !posting, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500);
  return page.evaluate(() => self.__posts.at(-1));
}
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  const before = await page.evaluate(zeroState);
  const sent = await postZero(page, 'rest day, still showed up');
  check('a post of 0 goes up, as the number 0 with its caption', sent && sent.amount === 0 && sent.caption === 'rest day, still showed up'
    && /\.mp4$/.test(sent.video_path || ''), JSON.stringify(sent));
  check('  with nothing said against it', !alerts.length, alerts.join(' | '));
  const after = await page.evaluate(zeroState);
  check('  it adds nothing to the day, and the day is judged as it was', after.done === before.done && after.hit === before.hit
    && after.chips === before.chips, JSON.stringify({before, after}));
  check('  the streaks are what they were', after.streak === before.streak && after.best === before.best && after.crew === before.crew,
    JSON.stringify({before, after}));
  check('  and it is a post, so today is unlocked, as any post unlocks it', after.posted === true);
  // In the feed and on its own, as "0 pushups": not hidden, not blank.
  const card = await page.evaluate(id => { const el = document.querySelector(`.post[data-post="${id}"]`); return el ? el.textContent.replace(/\s+/g, ' ') : null; }, sent.id);
  check('  it is in the feed, saying 0 pushups', card != null && /\+0 pushups\b/.test(card) && !/\+ pushups/.test(card) && /rest day, still showed up/.test(card), String(card));
  await page.evaluate(id => openPost(id), sent.id); await page.waitForTimeout(400);
  const one = await page.evaluate(() => (document.querySelector('#one') || document.body).textContent.replace(/\s+/g, ' '));
  check('  and on its own, saying 0 pushups', /\+0 pushups\b/.test(one), one.slice(0, 300));
  // Waiting in the outbox, it says 0 too, rather than " pushups".
  const box = await page.evaluate(() => { const keep = outbox.slice();
    outbox.splice(0, outbox.length, {id: -1, post: {group_id: S.groups[0].id, metric: 'pushups', amount: 0, day: today()}});
    const t = outboxCard(); outbox.splice(0, outbox.length, ...keep); return t; });
  check('  a 0 waiting to send says 0 pushups', /<b>0 pushups/.test(box), box.slice(0, 200));
});
// Totals: a month's and a year's running total, and what is left of it, do not move for a 0.
for (const schedule of ['monthly', 'yearly']) {
  await withPage({ ...NO_WHEEL, schedule, quotas: [{ metric: 'pushups', target: 200 }] }, async page => {
    await settle(page);
    const was = await page.evaluate(`(${zeroState})()`), hintWas = await page.evaluate(() => amountHint(S.groups[0], 'pushups'));
    const sent = await postZero(page);
    const now = await page.evaluate(`(${zeroState})()`), hintNow = await page.evaluate(() => amountHint(S.groups[0], 'pushups'));
    check(`a 0 adds nothing to the ${schedule === 'monthly' ? 'month' : 'year'}'s running total`, sent && sent.amount === 0
      && now.done === was.done && now.chips === was.chips && now.hit === was.hit && hintNow === hintWas,
      JSON.stringify({sent: sent && sent.amount, was, now, hintWas, hintNow}));
  });
}
// Still refused: below 0, and nothing at all. The box says so first; a post put together in
// code, which never goes through the box, is checked the same way before anything is sent.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await openForm(page);
  await giveTake(page, { name: 'neg.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048, 6) });
  const amt = page.locator('#dlg input[name=amount]');
  check('How many opens the decimal keyboard', await amt.getAttribute('inputmode') === 'decimal');
  await amt.fill('-3'); await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  check('  a negative number does not go up', await page.evaluate(() => self.__posts.length === 0 && $('#dlg').open));
  await amt.fill(''); await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  check('  and neither does an empty box', await page.evaluate(() => self.__posts.length === 0 && $('#dlg').open
    && $('#dlg form').amount.validity.valueMissing));
  await amt.fill('2');
  const minus = page.locator('#dlg .howmany button').first();
  await minus.click(); await minus.click(); await minus.click();
  check('  − goes down to 0 and stops there', await amt.inputValue() === '0', await amt.inputValue());
  const n = await page.evaluate(async () => {
    for (const v of ['', '-2', '1.555']) {
      const f = document.createElement('form');
      f.innerHTML = `<input name="amount" value="${v}"><input name="metric" value="pushups"><input name="caption" value="">`;
      await sendPost(f, S.groups[0].id);
    }
    return self.__posts.length;
  });
  await page.waitForTimeout(200);                  // the app's own dialogs are handed over one at a time
  check('  a post built without the box is refused the same way, empty, negative or with a third decimal', n === 0
    && alerts.filter(a => /Say how many first/.test(a)).length === 1 && alerts.filter(a => /a number, 0 or more, like 3 or 3\.25/.test(a)).length === 3,
    alerts.join(' | '));
});
// ---- progress and rewards: Your numbers, Badges, and the goal-done screen
const track = page => page.evaluate(() => {
  try { localStorage.milestone = '100000'; } catch (e) {}
  const g = S.groups[0]; g.created_at = '2025-01-01T00:00:00Z'; S.joined = {};
  g.quotas = [{metric: 'pushups', target: 50}, {metric: 'miles', target: 3.25}];
  S.totals = S.totals.filter(t => t.u !== 'u1'); S.hist = S.hist.filter(h => h.userId !== 'u1'); S.flags = [];
  const start = weekStart(today()), back = n => { const d = new Date(start + 'T12:00'); d.setDate(d.getDate() - n); return ymd(d); };
  const put = (id, day, amount, more = {}) => S.hist.push({id, groupId: 1, userId: 'u1', day, metric: 'pushups', amount, ts: 1, ...more});
  self.put = put; self.back = back;
  put(1, today(), 60); put(2, today(), 56);              // this week: 58
  put(3, back(7), 40);                                   // last week
  put(4, back(49), 38); put(5, back(48), 38);            // the first of the eight
  put(6, back(20), 900, {removed: true});                // taken down: counts for nothing
  put(7, back(21), 800); S.flags.push({id: 1, post: 7, outcome: 'upheld', amount: null, by: 'u2'});
  S.hist.push({id: 8, groupId: 1, userId: 'u2', day: today(), metric: 'pushups', amount: 999, ts: 1});
  for (let i = 0; i < 15; i++) for (const [m, n] of [['pushups', 50], ['miles', 3.25]]) S.totals.push({g: 1, u: 'u1', d: daysAgo(i), m, n});
  S.badges = [{u: 'u1', n: 10, ts: Date.now()}];
});
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => go('profile')); await page.waitForTimeout(700);
  await track(page); await page.evaluate(() => openSub('stats')); await page.waitForTimeout(400);
  const see = () => page.evaluate(() => ({chips: [...document.querySelectorAll('.nchips .chip')].map(b => b.textContent + (b.classList.contains('on') ? '*' : '')),
    avg: $('.navg').innerText.replace(/\s+/g, ' ').trim(), bars: [...document.querySelectorAll('.nbars span')].map(b => b.innerText.trim()),
    none: document.querySelectorAll('.nbars .none').length, tiles: [...document.querySelectorAll('.nums4 .card')].map(c => c.innerText.replace(/\s+/g, ' ').trim()), heat: document.querySelectorAll('.heat button').length}));
  let v = await see();
  check('Your numbers has a chip for each thing you track', v.chips.join() === 'Pushups*,Miles', JSON.stringify(v));
  check('  what a post is on average this week, and how that changed over 8 weeks', v.avg === '58 per post, on average Up 20 in 8 weeks', v.avg);
  check('  a bar a week, and a week with no posts is empty rather than 0', v.bars.join('|') === '38||||||40|58' && v.none === 5, JSON.stringify(v.bars));
  check('  nobody else\'s posts, nor one voted out or taken down', v.tiles[0] === '60 best post', JSON.stringify(v.tiles));
  check('  with the day streak and the days posted, and the thirty days still below', v.tiles[2] === '15 day streak' && v.tiles[3] === '4 days posted' && v.heat === 30, JSON.stringify(v.tiles));
  await page.locator('.nchips .chip:has-text("Miles")').click(); await page.waitForTimeout(150); v = await see();
  check('  another chip is that thing\'s numbers, and nothing posted says so', v.chips.join() === 'Pushups,Miles*' && /No miles posted yet this week/.test(v.avg) && v.none === 8, JSON.stringify(v));
  const short = await page.evaluate(() => { S.nmetric = 'pushups'; S.hist = []; put(1, today(), 60); put(2, daysAgo(8), 30); render(); return $('.navg').innerText; });
  check('  under two weeks of posts there is nothing to compare', !/ in \d+ weeks/.test(short), short);

  await track(page); await page.evaluate(() => { S.sub = null; render(); }); await page.waitForTimeout(200);
  await page.locator('.bshelf button').first().click(); await page.waitForTimeout(500);
  const rows = await page.evaluate(() => [...document.querySelectorAll('.brow')].map(r => r.innerText.replace(/\s+/g, ' ').trim()));
  check('a shield on your profile opens Badges, a row for each', rows.length === 9 && /^10-day streak You got this one .*Earned$/.test(rows[0]), JSON.stringify(rows));
  check('  the next one says how far off it is', rows[1] === '25-day streak 15 days done, 10 to go'
    && await page.locator('.brow.next .bbar').evaluate(b => b.style.getPropertyValue('--w')) === '60%', rows[1]);
  check('  and the rest are locked', rows[2] === '50-day streak Unlocks after 25' && rows[8] === '1000-day streak Unlocks after 500', JSON.stringify(rows));
  await page.locator('.brow').first().click(); await page.waitForTimeout(300);
  check('  an earned one still opens to when you got it', /earned/i.test(await page.locator('#dlg .bwin').innerText()));
});
// The post that finishes the goal: its own screen, once per group per day.
await withPage({ ...NO_WHEEL, samToday: true }, async page => {
  await settle(page);
  const was = await page.evaluate(() => { if (!bestPost('pushups')) S.hist.push({id: 1, groupId: 1, userId: 'u1', day: daysAgo(3), metric: 'pushups', amount: 15, ts: 1}); return bestPost('pushups'); });
  const need = Math.max(50, was + 12);
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048, 7) });
  await page.waitForFunction(() => $('#dlg').open && !!document.querySelector('#dlg input[name=amount]'), null, { timeout: 4000 }).catch(() => {});
  await page.locator('#dlg input[name=amount]').fill(String(need));
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(() => !$('#party').hidden, null, { timeout: 8000 }).catch(() => {});
  const t = await page.locator('#party').innerText();
  check('finishing the goal puts up the done screen', /Mornings is done for today\./.test(t) && /DAYS?/i.test(t), t);
  check('  with how long until the next badge', /days until your \d+-day badge/.test(t), t);
  check('  and a new best, because it is one', t.includes(`New best: ${need} pushups in one post`) && t.includes(`${need - was} more than your last best`), t);
  check('  not the share card on top of it', await page.locator('#make').isHidden());
  await page.locator('#party button:has-text("Share it")').click(); await page.waitForFunction(() => !$('#make').hidden, null, { timeout: 5000 }).catch(() => {});
  check('  Share it is the share screen there was before', await page.locator('#party').isHidden() && await page.locator('#make').isVisible());
  await page.evaluate(() => { $('#make').hidden = true; });
  const again = await page.evaluate(() => [goalDoneNew([1]).length, goalDoneNew([3]).length, goalDoneNew([3]).length].join());
  check('  once per group per day', again === '0,1,0', again);
  const calm = await page.evaluate(() => { goalDone([S.groups[0]], 'pushups', 10, 15); const one = $('#party').innerText; goalDone([S.groups[0]], 'pushups', 10, 0); return [one, $('#party').innerText].some(x => /New best/.test(x)); });
  check('  no new best for a smaller one, nor for a first ever post', calm === false);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('  and it holds still for somebody who asked for less motion', await page.locator('#party .ring path').evaluate(p => parseFloat(getComputedStyle(p).animationDuration)) === 0);
  await page.locator('#party button:has-text("Back to feed")').click(); await page.waitForTimeout(200);
  check('  Back to feed is the feed', await page.locator('#party').isHidden() && await page.evaluate(() => S.tab === 'feed'));
});
// ---- names (v76)
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  // Two more in the group, and one of them blocked.
  await page.evaluate(() => {
    for (const [id, u, n] of [['u7', 'jsmith', 'Justin'], ['u8', 'jules', 'Jules'], ['u9', 'jblock', 'Jay']]) S.profiles[id] = {id, username: u, display_name: n};
    S.groups[0].members.push('u7', 'u8', 'u9'); S.blocked.add('u9'); openChat('g:1');
  });
  await page.waitForTimeout(500);
  const box = page.locator('.csend [name=body]'), rows = () => page.locator('.mlist:not([hidden]) button').allInnerTexts().then(t => t.map(x => x.replace(/^[A-Z?]?\n+/, '').replace(/\s+/g, ' ')));
  await box.click(); await page.keyboard.type('get in here @');
  const all = await rows(), mine = await page.evaluate(() => me().username);
  check('@ lists the group\'s people, with Everyone last', all.length >= 3 && /Everyone @everyone$/.test(all.at(-1)) && all.some(x => /Justin @jsmith/.test(x)), JSON.stringify(all));
  check('  not you, and nobody blocked', !all.some(x => /@jblock/.test(x)) && !all.some(x => x.endsWith(`@${mine}`)), JSON.stringify(all));
  await page.keyboard.type('j');
  const js = await rows();
  check('  filtered as you type, Everyone still there', js.length === 3 && /@jules/.test(js[0] + js[1]) && /@jsmith/.test(js[0] + js[1]) && /@everyone/.test(js[2]), JSON.stringify(js));
  check('  over the box, in the same place on the screen, the first one lit', await page.evaluate(() => { const l = document.querySelector('.mlist').getBoundingClientRect(), f = document.querySelector('.csend').getBoundingClientRect();
    return l.bottom <= f.top + 1 && l.height > 60 && document.querySelector('.mlist button.on') === document.querySelector('.mlist button'); }));
  await page.locator('.mlist button[data-name=jsmith]').click();
  check('  a tap puts the name in, and the box keeps the keyboard', await box.inputValue() === 'get in here @jsmith ' && await page.evaluate(() => document.activeElement.name === 'body') && !(await rows()).length, await box.inputValue());
  await page.keyboard.type('and @e'); await page.keyboard.press('Tab');
  check('  Tab takes the one lit', await box.inputValue() === 'get in here @jsmith and @everyone ', await box.inputValue());
  await box.fill(''); await page.keyboard.type('mail me at sam@');
  check('  an email address is not a mention', !(await rows()).length);
  await box.fill(''); await page.keyboard.type('@zzz');
  check('  and nobody by that name is no list', !(await rows()).length);
  await box.fill('');
  // How one looks once it is sent.
  const say = await page.evaluate(() => { const g = S.groups[0], h = document.createElement('div');
    h.innerHTML = named('hey @jsmith and @everyone, not @nobody99 or a@jsmith or <b>@jules</b>', g); document.querySelector('#app').append(h);
    const m = [...h.querySelectorAll('.mt')], c = m[0] && getComputedStyle(m[0]);
    const r = {names: m.map(x => x.textContent), weight: c && c.fontWeight, green: c && c.color, want: (() => { const i = document.createElement('i'); i.style.color = 'var(--mkt)'; h.append(i); return getComputedStyle(i).color; })(), html: h.innerHTML, bold: h.querySelectorAll('b:not(.mt)').length};
    h.remove(); return r; });
  check('a mention is bold and green, and only for somebody who is in the group', say.names.join() === '@jsmith,@everyone,@jules' && +say.weight >= 700 && say.green === say.want, JSON.stringify(say));
  check('  and nothing typed is ever markup', /&lt;b&gt;/.test(say.html) && !say.bold, say.html);
  await page.evaluate(() => { S.msgs.push({id: 9901, groupId: 1, a: null, b: null, userId: 'u7', body: 'over to you @jules', ts: Date.now(), replyTo: null}); render(); });
  await page.waitForTimeout(300);
  if (await page.locator('[data-msg="9901"] .mt').count()) {
    await page.locator('[data-msg="9901"] .mt').click(); await page.waitForTimeout(300);
    check('  a tap on one opens their profile, not the reactions', await page.evaluate(() => S.who === 'u8'), await page.evaluate(() => String(S.who)));
  } else check('  a message with a name in it draws the name', false, await page.locator('.msgs').innerHTML());
});
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  await page.evaluate(() => { S.friends = ['u2']; openChat('u:u2'); }); await page.waitForTimeout(400);
  const box = page.locator('.csend [name=body]');
  await box.click(); await page.keyboard.type('hi @');
  check('a private chat has no list: there is only the one other person', await page.locator('.mlist:not([hidden])').count() === 0 && await box.inputValue() === 'hi @');
  await page.evaluate(() => { const g = S.groups[0]; g.name = '<img src=x onerror="self.__pwn=1">'; });
  const b = await page.evaluate(() => { S.chat = null; const m = me(); S.msgs.push({id: 77, groupId: 1, a: null, b: null, userId: 'u2', body: 'x', ts: Date.now()}); return bannerFor({table: 'messages', ev: 'INSERT', row: {id: 77, group_id: 1, user_id: 'u2', body: `@${m.username} look`, created_at: new Date().toISOString()}}); });
  check('the banner for one says so, goes to the line, and a group\'s name is never markup', b && /^mentioned you in &lt;img/.test(b.text) && b.msg === 77 && b.go === '#chat-g:1', JSON.stringify(b));
  // A push about a line in a chat opens the chat on that line; one about a comment on a post
  // the feed has not got to opens the post.
  await page.evaluate(() => { self.jumped = 0; jumpToMsg = id => { self.jumped = id; }; toMsg = 77; goTarget('#chat-g:1'); });
  await page.waitForTimeout(700);
  check('a tap on the push opens that very message', await page.evaluate(() => S.chat === 'g:1' && self.jumped === 77));
});
await withPage({ ...NO_WHEEL }, async page => {
  await settle(page);
  await page.evaluate(() => { S.profiles.u7 = {id: 'u7', username: 'jsmith', display_name: 'Justin'}; S.groups[0].members.push('u7'); render(); });
  const pid = await page.evaluate(() => { const p = S.posts.find(x => x.groupId === 1); openPost(p.id); return p.id; });
  await page.waitForTimeout(500);
  const ask = page.locator('#onewrap .cin [name=body]');
  if (!await ask.isVisible()) { await page.evaluate(id => { S.openc && S.openc.add ? S.openc.add(id) : 0; document.querySelector('#onewrap [onclick*=omment]')?.click(); }, pid); await page.waitForTimeout(400); }
  await ask.click(); await page.keyboard.type('nice @ju');
  check('a comment has the same list', await page.locator('#onewrap .mlist:not([hidden]) button').count() === 2);
  await page.keyboard.press('Escape');
  check('  Escape puts it away and keeps the words', await page.locator('#onewrap .mlist:not([hidden])').count() === 0 && await ask.inputValue() === 'nice @ju');
});
// ---- decimals (v75)
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { const g = S.groups.find(x => x.id === 1); g.quotas = [{metric: 'miles', target: 6.5}]; S.totals = []; S.hist = []; });
  await openForm(page);
  await giveTake(page, { name: 'dec.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048, 6) });
  const amt = page.locator('#dlg input[name=amount]'), hint = () => page.locator('#amthint').innerText();
  check('How many names what is counted, and starts on what is left', await page.locator('#amtlabel').innerText() === 'How many miles' && await amt.inputValue() === '6.5');
  await amt.fill('3,25');
  check('  a comma is a decimal point, and the line says what will be left', await hint() === '3.25 left today after this', await hint());
  await page.locator('#dlg .howmany button').last().click();
  check('  + still goes up by one', await amt.inputValue() === '4.25' && await hint() === '2.25 left today after this', await hint());
  await page.locator('#dlg .howmany button').first().click();
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(900);
  const sent = await page.evaluate(() => self.__posts.map(p => p.amount));
  check('  and it goes up as a number', sent.length === 1 && sent[0] === 3.25, JSON.stringify(sent));
});
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  const r = await page.evaluate(() => {
    const g = S.groups.find(x => x.id === 1); g.quotas = [{metric: 'miles', target: 0.3}];
    S.totals = [0.1, 0.2].map(n => ({g: 1, u: 'u1', d: today(), m: 'miles', n}));
    const a = {done: done(g, 'u1', 'miles'), hit: hit(g, 'u1')};
    g.quotas = [{metric: 'miles', target: 6.5}];
    return {...a, short: shortOf(g, 'u1'), cd: countdownOf(g, 'u1'), goal: goalsForPhone('u1')[0], read: quotasOf([{metric: 'miles', target: 4, exact: 3.25}, {metric: 'x', target: 5}])};
  });
  check('0.1 and 0.2 make 0.3, and that is the goal', r.done === 0.3 && r.hit === true, JSON.stringify(r));
  check('  what is left has no rounding noise', r.short[0] === '6.2 miles', JSON.stringify(r.short));
  check('  a widget from before decimals only gets whole numbers, with the real ones beside them',
    r.cd.cdLeft === 7 && r.cd.cdLeftExact === 6.2 && r.goal.left === 7 && r.goal.target === 7 && r.goal.leftExact === 6.2 && r.goal.targetExact === 6.5, JSON.stringify(r));
  check('  a goal stored as two numbers is read as the exact one', JSON.stringify(r.read) === '[{"metric":"miles","target":3.25},{"metric":"x","target":5}]', JSON.stringify(r.read));
  await page.evaluate(() => groupDlg(S.groups.find(x => x.id === 1))); await page.waitForTimeout(200);
  await page.locator('#dlg input[name=target]').first().fill('none');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(300);
  check('a goal that is not a number is refused, with the form left up', alerts.some(a => /A goal has to be a number above 0/.test(a)) && await page.evaluate(() => $('#dlg').open), alerts.join('|'));
  await page.locator('#dlg input[name=target]').first().fill('3,25');
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(700);
  const e = await page.evaluate(() => self.__edits.filter(x => x.table === 'groups' && x.quotas).at(-1));
  check('  3,25 saves as the goal, and rounded up for older phones', e && JSON.stringify(e.quotas) === '[{"metric":"miles","target":4,"exact":3.25}]', JSON.stringify(e));
  const cut = await page.evaluate(() => {
    const d = document.createElement('div'); d.innerHTML = cutField({amount: 6.5, metric: 'miles'}); document.body.append(d);
    const i = d.querySelector('input'), out = [i.value];
    cutBy(d.querySelector('button'), -1); out.push(i.value);
    i.value = '3,25'; cutSet(i); out.push(i.value);
    i.value = '99'; cutSet(i); out.push(i.value);
    d.remove(); return out.join('|');
  });
  check('part of a post can be flagged in decimals', cut === '6.5|5.5|3.25|6.5', cut);
});
// The moderators' screen shows a reported 0 post's amount rather than leaving the line out.
await withPage(SIGNED_IN, async page => {
  await settle(page);
  const html = await page.evaluate(() => { try { S.reports = {tab: 'open', open: [{id: 61, what: 'post', amount: 0, metric: 'miles', caption: 'zero',
      reporters: [], reason: 'fake', n: 1, poster_id: me().id, poster_name: 'Ari'}], done: [], err: '', others: null};
      return reportView(61); } catch (e) { return 'threw: ' + e.message; } });
  check('a reported 0 post says 0 miles on the moderators\' screen', /0 miles/.test(html), html.slice(0, 300));
});
// "Post first, invite later" goes to the camera too.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => { myCodes[1] = 'abc123XYZ789'; inviteDlg(1, true); }); await page.waitForTimeout(300);
  await page.locator('#dlg button:has-text("Post first, invite later")').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  check('"Post first, invite later" opens the camera', await page.evaluate(() => $('#cam').open && CAM.for === 'post' && postFor === 1));
  await page.evaluate(() => camClose());
});

// ---- finding, joining, leaving and deleting groups (v74)
const LOCKIN = { id: 40, name: 'Lock In', avatar_path: null, quotas: [{ metric: 'pushups', target: 100 }], schedule: 'daily', per_week: null, active_days: [0, 1, 2, 3, 4, 5, 6], people: 4, requested: false };
const LEGDAY = { ...LOCKIN, id: 41, name: 'Leg Day', quotas: [{ metric: 'squats', target: 50 }], people: 6, requested: true };
const FOUND = { groups: [LOCKIN, LEGDAY], people: [{ id: 'u8', username: 'samlock', display_name: 'Sam Lock', avatar_path: null, groups: 2 }] };
const crew = (page, fn) => page.evaluate(f => (self.__crew || []).filter(c => c.fn === f), fn);
await withPage({ ...NO_WHEEL, noGroup: true, found: FOUND, theirs: [LOCKIN] }, async (page, alerts) => {
  await settle(page);
  await page.locator('#app .way:has-text("Find a group")').click(); await page.waitForTimeout(300);
  check('Find a group opens from the no-group screen, with a way in by link', await page.locator('#findq').count() === 1
    && await page.locator('#app .way:has-text("I have an invite link")').count() === 1);
  await page.locator('#findq').pressSequentially('l'); await page.waitForTimeout(500);
  check('  one letter asks nothing', (await crew(page, 'find_groups')).length === 0);
  await page.locator('#findq').pressSequentially('ock', { delay: 30 }); await page.waitForTimeout(700);
  check('  typing asks once, when it stops', JSON.stringify(await crew(page, 'find_groups')) === JSON.stringify([{ fn: 'find_groups', p_q: 'lock' }]), JSON.stringify(await crew(page, 'find_groups')));
  const txt = await page.innerText('#app');
  check('  groups show name, goal and people, and people their groups', /Lock In\n100 pushups a day · 4 people/.test(txt) && /Sam Lock\n@samlock · 2 groups/.test(txt)
    && /Groups are private\. The owner accepts your request\./.test(txt), txt);
  check('  the box keeps the keyboard while results come in', await page.evaluate(() => document.activeElement.id) === 'findq');
  await page.locator('.fcard[data-find="40"] button').click(); await page.waitForTimeout(300);
  check('  Request asks, and says Requested', (await crew(page, 'ask_to_join')).map(c => c.gid).join() === '40' && await page.locator('.fcard[data-find="40"] button').innerText() === 'Requested');
  await page.evaluate(() => { self.confirm = () => false; });
  await page.locator('.fcard[data-find="41"] button').click(); await page.waitForTimeout(400);
  check('  tapping Requested offers to cancel, and no keeps it', alerts.some(a => /Cancel your request to Leg Day\?/.test(a)) && (await crew(page, 'cancel_join')).length === 0, alerts.join('|'));
  await page.evaluate(() => { self.confirm = () => true; });
  await page.locator('.fcard[data-find="41"] button').click(); await page.waitForTimeout(400);
  check('    and yes takes it back', (await crew(page, 'cancel_join')).map(c => c.gid).join() === '41' && await page.locator('.fcard[data-find="41"] button').innerText() === 'Request');
  await page.locator('.fcard:has-text("Sam Lock")').click(); await page.waitForTimeout(400);
  check('  a person opens to their groups, still as they were left', /Sam Lock's groups/i.test(await page.innerText('#app')) && await page.locator('.fcard').count() === 1
    && (await crew(page, 'groups_of_person'))[0].p_user === 'u8');
  await page.locator('#app .backx').click(); await page.waitForTimeout(500);
  check('  back is the search, with what was typed and found', await page.locator('#findq').inputValue() === 'lock' && await page.locator('.fcard').count() === 3);
  await page.locator('#app .backx').click(); await page.waitForTimeout(500);
  check('  and back again is Find your crew', /Find your crew/i.test(await page.innerText('#app')) && await page.evaluate(() => !S.find));
});
await withPage({ ...NO_WHEEL, noGroup: true, found: { groups: [], people: [] } }, async page => {
  await settle(page);
  await page.locator('#app .way:has-text("Find a group")').click(); await page.waitForTimeout(300);
  await page.locator('#findq').fill('zzzz'); await page.waitForTimeout(700);
  check('a search that finds nothing says so', await page.innerText('#fgr') === 'No groups or people found.', await page.innerText('#fgr'));
});
await withPage({ ...NO_WHEEL, found: FOUND, crewRefuse: { ask_to_join: { code: 'P0001', message: "That's a lot of requests for one day. Try again tomorrow.", hint: 'write_limit' } } }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => go('groups')); await page.waitForTimeout(300);
  check('the Groups tab has Join a group beside New group', (await page.locator('#app .two2 button').allInnerTexts()).join('|') === 'Join a group|New group');
  await page.locator('#app button:has-text("Join a group")').click(); await page.waitForTimeout(300);
  await page.locator('#findq').fill('lock'); await page.waitForTimeout(700);
  await page.locator('.fcard[data-find="40"] button').click(); await page.waitForTimeout(400);
  check('  a refused request goes back to Request, and says why', await page.locator('.fcard[data-find="40"] button').innerText() === 'Request' && alerts.some(a => /a lot of requests for one day/.test(a)), alerts.join('|'));
  await page.evaluate(() => go('feed')); await page.waitForTimeout(300);
  check('  and a tab leaves the search', await page.evaluate(() => !S.find) && await page.locator('#findq').count() === 0);
});
await withPage({ ...NO_WHEEL, asks: [{ id: 5, group_id: 1, user_id: 'u7', username: 'maya', display_name: 'Maya', avatar_path: null, created_at: '2026-12-01T00:00:00Z' },
  { id: 6, group_id: 1, user_id: 'u6', username: 'leo', display_name: 'Leo', avatar_path: null, created_at: '2026-12-01T00:00:00Z' }] }, async page => {
  await settle(page);
  await page.evaluate(() => go('groups')); await page.waitForTimeout(300);
  const card = page.locator('#app .card.asking').first();
  check('the owner sees who is asking', /Maya requested to join Mornings\n@maya/.test(await card.innerText()), await card.innerText());
  await card.locator('button:has-text("Accept")').click(); await page.waitForTimeout(700);
  await page.locator('#app .card.asking button:has-text("Decline")').click(); await page.waitForTimeout(700);
  check('  Accept and Decline each answer that one', JSON.stringify((await crew(page, 'answer_join')).map(c => [c.p_id, c.p_yes])) === '[[5,true],[6,false]]');
  check('  and both cards go', await page.locator('#app .card.asking').count() === 0);
});
// The group sheet: leaving and deleting.
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  check('Share streak is on the group page', await page.locator('#app button:has-text("Share streak")').count() === 1);
  await page.locator('#app button:has-text("Manage")').click(); await page.waitForTimeout(200);
  const sheet = await page.locator('#dlg').innerText();
  check('Manage is titled with the group and holds the four things', /^Mornings/i.test(sheet) && ['Edit group', 'Notifications', 'Leave group', 'Delete group', 'Only the owner sees this'].every(t => sheet.includes(t)), sheet);
  await page.locator('#dlg button:has-text("Delete group")').click(); await page.waitForTimeout(200);
  const del = await page.locator('#dlg').innerText();
  check('deleting says what goes, for how many, and what stays', /Delete Mornings\?/i.test(del) && /The group, its chat and everyone's proof in it are gone for all 2 people\. Badges stay\./.test(del), del);
  await page.locator('#dlg input[name=sure]').fill('Evenings');
  await page.locator('#dlg button.danger').click(); await page.waitForTimeout(300);
  check('  the wrong name deletes nothing', (await crew(page, 'delete_group')).length === 0 && alerts.some(a => /Type Mornings to confirm/.test(a)), alerts.join('|'));
  await page.locator('#dlg input[name=sure]').fill(' mornings ');
  await page.locator('#dlg button.danger').click(); await page.waitForTimeout(700);
  check('  the right one asks the server, and leaves the group page', (await crew(page, 'delete_group')).map(c => c.gid).join() === '1' && await page.evaluate(() => !S.open && !$('#dlg').open));
});
await withPage({ ...NO_WHEEL, crewRefuse: { delete_group: { code: 'P0001', message: "something in this group is under review, so it can't be deleted yet", hint: 'under_review' } } }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { openGroup(1); deleteGroupDlg(1); }); await page.waitForTimeout(300);
  await page.locator('#dlg input[name=sure]').fill('Mornings');
  await page.locator('#dlg button.danger').click(); await page.waitForTimeout(500);
  check('a group under review says so and stays', alerts.some(a => /under review/.test(a)) && await page.evaluate(() => S.open === 1 && S.groups.some(g => g.id === 1)), alerts.join('|'));
  await page.evaluate(() => { dlg(); self.confirm = () => false; leaveGroup(1); }); await page.waitForTimeout(400);
  check('leaving asks first, and tells an owner who takes over', alerts.some(a => /Leave Mornings\?/.test(a) && /longest becomes the owner/.test(a)) && (await crew(page, 'leave_group')).length === 0, alerts.join('|'));
  await page.evaluate(() => { self.confirm = () => true; leaveGroup(1); }); await page.waitForTimeout(700);
  check('  and yes leaves', (await crew(page, 'leave_group')).map(c => c.gid).join() === '1' && await page.evaluate(() => !S.open));
});
await withPage(NO_WHEEL, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => { self.confirm = () => false; groupDlg(S.groups.find(x => x.id === 1)); }); await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Mornings 2');
  await page.locator('#dlg button:has-text("add wheel")').click(); await page.waitForTimeout(300);
  check('going to the wheel with something unsaved asks first', alerts.some(a => /Leave without saving/.test(a)) && await page.locator('#dlg input[name=name]').inputValue() === 'Mornings 2', alerts.join('|'));
});

// The group card: Chat, Invite a friend, one History button, and Manage.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => openGroup(1)); await page.waitForTimeout(400);
  const card = await page.locator('#app .card').first().innerText();
  check('the group card has one History button', await page.locator('#app #histbtn').count() === 1
    && await page.locator('#app .card button:has-text("This month"), #app .card button:has-text("Recaps")').count() === 0, card);
  check('  beside Chat and Invite a friend, with Manage as a small link', /Chat/.test(card) && /Invite a friend/.test(card) && /Manage/.test(card), card);
  await page.locator('#app #histbtn').click(); await page.waitForTimeout(500);
  const tabs = await page.locator('#app .htabs button').allInnerTexts();
  check('  History opens on This month, with a Recaps tab beside it', tabs.length === 2 && /This month/.test(tabs[0]) && /Recaps/.test(tabs[1])
    && await page.evaluate(() => S.sub && S.sub.kind === 'month') && await page.locator('#app .mgrid').count() > 0, tabs.join(' | '));
  await page.locator('#app .htabs button:has-text("Recaps")').click(); await page.waitForTimeout(400);
  check('  and Recaps has what it always had', await page.evaluate(() => S.sub && S.sub.kind === 'recaps') && /still filling up/i.test(await page.innerText('#app')));
  await page.evaluate(() => closeSub()); await page.waitForTimeout(400);
  check('  and the way back goes to the group', await page.evaluate(() => !S.sub && S.open === 1));
});

// The New group form: presets, name, how often, the quota, the forfeit; photo and goal behind More.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => groupDlg()); await page.waitForTimeout(300);
  const txt = await page.locator('#dlg').innerText();
  const at = w => txt.indexOf(w);
  check('the form goes presets, name, how often, quota', at('Quick start') >= 0 && at('Quick start') < at('Name') && at('Name') < at('How often')
    && at('How often') < at('Daily quota'), txt.slice(0, 400));
  const tiles = await page.locator('#dlg .sched .stile b').allInnerTexts();
  check('  How often is five tiles', tiles.join('|') === 'Every day|Set days|Days a week|Per month|Per year', tiles.join('|'));
  check('    in two columns, each with a line under it', await page.evaluate(() => getComputedStyle($('#dlg .sched')).gridTemplateColumns.split(' ').length === 2)
    && await page.locator('#dlg .sched .stile em').count() === 5);
  check('  with no "Only on certain days" box any more', await page.locator('#dlg input[name=somedays]').count() === 0 && !/Only on certain days|Daily quota \(per person\)/.test(txt));
  check('  the picture and the goal behind More, shut for a new group', !(await page.locator('#dlg details.gmore').evaluate(d => d.open))
    && await page.locator('#dlg details.gmore #avprev').count() === 1 && await page.locator('#dlg details.gmore textarea[name=goal]').count() === 1);
  await page.locator('#dlg .stile:has(input[value=weekly])').click(); await page.waitForTimeout(100);
  check('  Days a week shows a stepper at 3', await page.locator('#gweek').isVisible() && (await page.locator('#gweekn').innerText()) === '3');
  check('    and the quota is a daily one, with its one line', (await page.locator('#qlabel').innerText()) === 'Daily quota'
    && /hit 3 days and the week counts/.test(await page.locator('#qhelp').innerText()), await page.locator('#qhelp').innerText());
  await page.locator('#gweek button[aria-label="One day more"]').click();
  check('    which + moves on', (await page.locator('#gweekn').innerText()) === '4' && /hit 4 days/.test(await page.locator('#qhelp').innerText()));
  await page.locator('#dlg .stile:has(input[value=monthly])').click(); await page.waitForTimeout(100);
  check('  Per month calls it a Monthly total', (await page.locator('#qlabel').innerText()) === 'Monthly total' && await page.locator('#gweek').isHidden());
  await page.locator('#dlg .stile:has(input[value=yearly])').click();
  check('  Per year a Yearly total', (await page.locator('#qlabel').innerText()) === 'Yearly total');
  await page.locator('#dlg .stile:has(input[value=days])').click();
  check('  Set days the quota on those days, with the day chips', (await page.locator('#qlabel').innerText()) === 'Quota on those days' && await page.locator('#gdays').isVisible());
});
// Editing: More is open when there is something in it, and a new schedule asks first.
await withPage({ ...NO_WHEEL, extraGroups: [{ id: 2, name: 'Readers', goal: 'a book a week', quotas: [{ metric: 'pages', target: 10 }] }] }, async (page, alerts) => {
  await settle(page);
  await page.evaluate(() => groupDlg(S.groups.find(x => x.id === 2))); await page.waitForTimeout(300);
  check('editing a group with a goal opens More already', await page.locator('#dlg details.gmore').evaluate(d => d.open));
  await page.locator('#dlg .stile:has(input[value=monthly])').click();
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(500);
  check('  changing how often asks first', alerts.some(a => /Streaks will be recounted/.test(a)), alerts.join(' | '));
  check('    and saying no saves nothing', await page.evaluate(() => !self.__edits.some(e => e.table === 'groups' && 'schedule' in e)) && await page.evaluate(() => $('#dlg').open));
  await page.evaluate(() => { self.confirm = () => true; });
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(1200);
  const w = await page.evaluate(() => self.__edits.filter(e => e.table === 'groups' && 'schedule' in e).at(-1));
  check('    and yes saves it', w && w.schedule === 'monthly' && w.per_week === null, JSON.stringify(w));
  check('  and the group is monthly once it is read back', await page.evaluate(() => schedOf(S.groups.find(x => x.id === 2))) === 'monthly');
});
await withPage(NO_WHEEL, async page => {
  await settle(page);
  await page.evaluate(() => groupDlg()); await page.waitForTimeout(300);
  await page.locator('#dlg input[name=name]').fill('Run club');
  await page.locator('#dlg .stile:has(input[value=weekly])').click();
  await page.locator('#dlg button.primary').click(); await page.waitForTimeout(1200);
  const w = await page.evaluate(() => self.__edits.filter(e => e.table === 'groups' && 'schedule' in e).at(-1));
  check('a new weekly group saves its days a week with it', w && w.schedule === 'weekly' && w.per_week === 3, JSON.stringify(w));
});

// The comment box under each post is exactly what it was.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const box = await page.evaluate(() => { const f = document.querySelector('.post .cmts form.cin');
    return f && [...f.children].map(x => `${x.tagName.toLowerCase()}.${x.className}|${x.getAttribute('placeholder') || x.textContent.trim()}`).join(' / '); });
  check('the comment box under a post is unchanged', box === 'button.emo| / textarea.autogrow|Write a comment / button.primary|Send', box);
});

// ---- the month's awards
// On the group page, this month's as they stand: who is on track for each one.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const set = () => page.evaluate(() => {
    const t = today();
    S.totals = S.totals.filter(x => !x.d.startsWith(t.slice(0, 7)));
    S.totals.push({g: 1, u: 'u2', d: t, m: 'pushups', n: 120}, {g: 1, u: 'u1', d: t, m: 'pushups', n: 60});
    openGroup(1);
  });
  await set(); await page.waitForTimeout(400);
  const card = page.locator('#app .card.awards');
  const txt = await card.innerText().catch(() => '');
  const month = await page.evaluate(() => monthName(`${today().slice(0, 8)}01`));
  check('the group page has this month\'s awards', new RegExp(`${month} awards`).test(txt), txt);
  check('  with the days left', /\d+ days? left/.test(txt) && await page.evaluate(() =>
    new RegExp(`${dayNo(monthEndOf(today().slice(0, 8) + '01')) - dayNo(today()) + 1} days? left`).test(document.querySelector('.card.awards').innerText)), txt);
  check('  and says it is a race, not a verdict', /Who's on track right now\. Anyone can still take it\./.test(txt), txt);
  check('  Most in one video, with who is ahead and by how much', /Most in one video\s*Sam · 120 pushups/.test(txt), txt);
  check('  the first three somebody is on, in order, and a way to all of them', /Most in one video[\s\S]*Longest streak[\s\S]*Most total/.test(txt)
    && !/Never missed a day/.test(txt) && /See all 5 awards/.test(txt), txt);
  check('  in a soft rounded card, not a box', await card.evaluate(el => { const c = getComputedStyle(el); return parseFloat(c.borderTopLeftRadius) >= 12 && c.borderTopStyle === 'none'; }));
  // Somebody you blocked is hidden from it, and the award does not move to you.
  await page.evaluate(() => { S.blocked.add('u2'); render(); });
  await page.waitForTimeout(250);
  const hid = await page.locator('#app .card.awards').innerText();
  check('  somebody you blocked is left off it, and nobody else is put in their place',
    !/Sam/.test(hid) && !/Most in one video/.test(hid) && !/Most total/.test(hid) && !/You · 60/.test(hid), hid);
  await page.evaluate(() => { S.blocked.delete('u2'); render(); });
  // The Awards page, from the card's button: every award that applies, and back to where it was.
  await page.locator('#app .card.awards .aall').scrollIntoViewIfNeeded();
  const y0 = await page.evaluate(() => scrollY);
  await page.locator('#app .card.awards .aall').click();
  await page.waitForTimeout(500);
  const aw = await page.evaluate(() => ({h: document.querySelector('#app .hdr h1')?.textContent, cards: document.querySelectorAll('#app .awcard').length,
    chips: [...document.querySelectorAll('#app .awmonths .chip')].map(c => c.textContent), on: document.querySelector('#app .awmonths .chip.on')?.textContent,
    text: document.querySelector('#app').innerText, sub: S.sub && S.sub.kind, open: S.open, tab: S.tab}));
  check('the button opens the Awards page, once, over the group', aw.h === 'Awards' && aw.sub === 'awards' && aw.open === 1 && aw.tab === 'groups', JSON.stringify(aw).slice(0, 300));
  check('  a card for each of the five, this month chosen', aw.cards === 5 && aw.on === aw.chips[0], JSON.stringify(aw.chips));
  check('  a race, not a verdict, with the leader and the bars', /days? left\. This is a race, not a verdict\./.test(aw.text) && /Biggest single post/.test(aw.text)
    && await page.locator('#app .awcard .awbar').count() > 0, aw.text.slice(0, 400));
  check('  and nobody has a like yet, so Crowd favorite is up for grabs', /Crowd favorite\s*Most likes and reactions received\s*Up for grabs/.test(aw.text), aw.text);
  await page.evaluate(() => closeSub());
  await page.waitForTimeout(600);
  check('  back goes to the group where it was', await page.evaluate(() => !S.sub && S.open === 1) && Math.abs(await page.evaluate(() => scrollY) - y0) < 4, `${y0} → ${await page.evaluate(() => scrollY)}`);
  // A group of one has no awards.
  await page.evaluate(() => { S.groups[0].members = ['u1']; render(); });
  await page.waitForTimeout(250);
  check('a group of one has none', await page.locator('#app .card.awards').count() === 0);
});

// At the start of last month's recap: one award a screen, then the clips.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const r = await page.evaluate(async () => {
    const t = new Date(), y = t.getFullYear(), mo = t.getMonth() - 1;
    const from = ymdOf(new Date(y, mo, 1).getFullYear(), new Date(y, mo, 1).getMonth(), 1), d = n => fromDayNo(dayNo(from) + n);
    S.totals = S.totals.filter(x => !x.d.startsWith(from.slice(0, 7)));
    S.hist = S.hist.filter(x => !x.day.startsWith(from.slice(0, 7)));
    S.groups[0].created_at = new Date(Date.now() - 90 * 864e5).toISOString(); S.joined = {};
    for (let i = 0; i < 6; i++) S.totals.push({g: 1, u: 'u1', d: d(i), m: 'pushups', n: 50});
    S.totals.push({g: 1, u: 'u2', d: d(2), m: 'pushups', n: 140});
    S.hist.push({id: 9001, groupId: 1, userId: 'u2', day: d(2), ts: Date.parse(d(2)), metric: 'pushups', amount: 140, path: 'last.mp4', url: '/x.mp4', until: Date.now() + 1e8});
    const rec = recapsOf(S.groups[0]).find(x => x.kind === 'month' && x.from === from);
    await openRecap(1, rec.key);
    return {key: rec.key, awards: R && R.awards.map(a => `${a.k}:${a.n}:${a.winners.join('+')}`), month: monthName(from),
      streak: (R.awards.find(a => a.k === 'streak') || {}).n};
  });
  await page.waitForTimeout(300);
  const first = await page.locator('#recap').innerText();
  check("a month's recap opens on its awards", await page.locator('#recap .pane.award').count() === 1 && /Most in one video/i.test(first), first);
  check('  one to a screen, with a big number and whose it is', /140/.test(first) && /pushups in one video/.test(first) && /Sam/.test(first)
    && await page.locator('#recap .aw-faces .av').count() === 1, first);
  check('  and the month named', new RegExp(`${r.month} awards`).test(first), first);
  check('  with the rest of the month in a small box', /Also this month/i.test(first) && /Longest streak/i.test(first) && new RegExp(`You · ${r.streak} days`).test(first), first + JSON.stringify(r));
  check('  on the dark full screen the recap already is', await page.evaluate(() => getComputedStyle($('#recap')).backgroundColor) === 'rgb(5, 7, 6)');
  await page.locator('#recap .tap.fwd').click(); await page.waitForTimeout(200);
  const second = await page.locator('#recap').innerText();
  // Six days done, and the month's pass carrying the seventh, the way a streak counts it.
  check('  the next screen is the next award', r.streak === 7 && /Longest streak/i.test(second) && new RegExp(`\\b${r.streak}\\b`).test(second) && /days in a row/.test(second), second);
  check('  and every award gets a bar of its own beside the clips', await page.locator('#recap .bars i').count() === r.awards.length + 1, JSON.stringify(r));
  // Asked in the same breath as the step: the stand-in clip is not a real file, and a clip
  // that will not play moves the player on by itself.
  const clip = await page.evaluate(n => { for (let i = 1; i < n; i++) stepRecap(1);
    return !!document.querySelector('#recap video.face') && !document.querySelector('#recap .pane.award'); }, r.awards.length);
  check('  then the clips', clip);
  await page.evaluate(() => closeRecap());

  // A month of pictures only still has its awards, so its recap is there for them.
  const pics = await page.evaluate(async () => {
    const was = S.hist;
    S.hist = S.hist.map(h => h.id === 9001 ? {...h, path: 'last.jpg'} : h);
    const rec = recapsOf(S.groups[0]).find(x => x.kind === 'month' && !x.posts.length);
    if (!rec) { S.hist = was; return null; }
    await openRecap(1, rec.key);
    const out = {n: R ? R.awards.length : 0, clips: R ? R.clips.length : -1};
    S.hist = was;
    return out;
  });
  check('a month with no clips, only pictures, still opens on its awards', pics && pics.n > 0 && pics.clips === 0, JSON.stringify(pics));
  await page.evaluate(() => closeRecap());
});

// ---- the take, watched back before it is posted
// The same player a posted clip has, and a feed that gives back its decoders while it plays:
// a phone decodes only a few videos at once, and a preview that ran out of them froze with
// the sound still going.
const LONG = FFMPEG ? longClip() : null;
if (LONG) await withPage(NO_WHEEL, async page => {
  await settle(page);
  // A clip watched in the feed first, which holds its source from then on.
  await page.evaluate(() => { const v = document.querySelector('#app .reel video.proof'); v.dataset.go = '1'; attachClip(v); });
  check('a feed clip that was watched holds its source', await page.evaluate(() => !!document.querySelector('#app .reel video.proof[src]')));
  await page.locator('.bar .add').click();
  await page.waitForFunction(() => $('#cam').open, null, { timeout: 4000 }).catch(() => {});
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => camToPhone());
  await (await chooser).setFiles({ name: 'clip.webm', mimeType: 'video/webm', buffer: LONG });
  await page.waitForFunction(() => $('#dlg').open && !!document.querySelector('#takeprev video'), null, { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelector('#takeprev video').readyState >= 1, null, { timeout: 8000 }).catch(() => {});
  await page.evaluate(() => { self.__file = recorded; });     // for the posted clip below
  const ctl = sel => page.evaluate(sel => [...document.querySelector(sel).children].map(e => `${e.tagName.toLowerCase()}.${e.className}`).filter(x => !/^video|^img|badge|bust|reacts/.test(x)).join('|'), sel);
  const feedCtl = await ctl('#app .reel'), takeCtl = await ctl('#takeprev .reel');
  check('the take on the Post screen has the posted clip\'s player, the same controls', takeCtl === feedCtl && /play/.test(takeCtl) && /spd/.test(takeCtl) && /prg/.test(takeCtl),
    `${takeCtl} vs ${feedCtl}`);
  check('  and nothing more under it than before: the buttons below are the form\'s', await page.locator('#takeprev > *').count() === 1);
  const box = await page.evaluate(() => { const v = $('#takeprev video'), r = v.getBoundingClientRect();
    return {w: r.width, h: r.height, vw: v.videoWidth, vh: v.videoHeight, fit: getComputedStyle(v).objectFit, max: innerHeight * .46}; });
  check('  a portrait clip shows whole, at the size the preview always had', box.vh > box.vw && box.fit === 'contain' && box.h <= box.max + 1 && box.h > 100, JSON.stringify(box));
  check('while it is up, the feed under it holds no video at all', await page.evaluate(() => !document.querySelector('#app video[src], #one video[src]')));

  // Watched, and the picture keeping up with the sound: every half second the clock moves,
  // and so do the frames, at 1x and at 2x.
  await page.evaluate(() => { const v = $('#takeprev video'); v.muted = true; self.__fr = 0;
    const tick = () => { self.__fr++; self.__mt = v.currentTime; v.requestVideoFrameCallback(tick); }; v.requestVideoFrameCallback(tick); });
  await page.locator('#takeprev video').click({ position: { x: 150, y: 120 } });
  const watch = n => page.evaluate(async n => { const v = $('#takeprev video'), out = [];
    for (let i = 0; i < n; i++) { const t = v.currentTime, f = self.__fr; await new Promise(r => setTimeout(r, 500));
      out.push({dt: +(v.currentTime - t).toFixed(2), df: self.__fr - f, lag: +Math.abs(v.currentTime - self.__mt).toFixed(2)}); }
    return out; }, n);
  const in1 = await watch(4);
  check('  tapping it plays it, with the picture moving all the way with the sound', in1.every(x => x.dt > .3 && x.df > 3 && x.lag < .5), JSON.stringify(in1));
  check('  and the reel says it is playing, the way a posted clip\'s does', await page.evaluate(() => $('#takeprev .reel').classList.contains('started')));
  await page.locator('#takeprev .reel .spd').click();
  await page.locator('#takeprev .reel .spdm button:has-text("2×")').click();
  const in2 = await watch(4);
  check('  2x from the speed chip, the picture still in step', await page.evaluate(() => $('#takeprev video').playbackRate === 2 && $('#takeprev .spd').textContent === '2×')
    && in2.every(x => x.dt > .7 && x.df > 3 && x.lag < .6), JSON.stringify(in2));
  await page.locator('#takeprev .reel .spd').click();
  await page.locator('#takeprev .reel .spdm button:has-text("1×")').click();
  check('  and back to 1x', await page.evaluate(() => $('#takeprev video').playbackRate === 1));
  // The posted player's gestures, by the posted player's own code (they are all keyed on
  // .reel video.proof). A side held while it plays is double speed until it is let go, and
  // letting go is not a tap that pauses it.
  const vb = await page.locator('#takeprev video').boundingBox();
  await page.mouse.move(vb.x + vb.width * .88, vb.y + vb.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(600);
  const fast = await page.evaluate(() => ({r: $('#takeprev video').playbackRate, fast: $('#takeprev .reel').classList.contains('fast'), hud: $('#takeprev .hud').textContent}));
  const inHold = await watch(2);
  await page.mouse.up();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => ({r: $('#takeprev video').playbackRate, fast: $('#takeprev .reel').classList.contains('fast'), playing: !$('#takeprev video').paused}));
  check('  holding a side plays it at 2x, said over it, the picture in step', fast.r === 2 && fast.fast && /2×/.test(fast.hud)
    && inHold.every(x => x.dt > .7 && x.df > 3 && x.lag < .6), JSON.stringify({fast, inHold}));
  check('    and letting go puts it back to normal speed, still playing', after.r === 1 && !after.fast && after.playing, JSON.stringify(after));
  // A hold in the middle is a tap there, as on a posted clip: play and pause, not speed.
  await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
  await page.mouse.down(); await page.waitForTimeout(600);
  const midHold = await page.evaluate(() => $('#takeprev video').playbackRate);
  await page.mouse.up(); await page.waitForTimeout(200);
  check('    a hold in the middle is not a speed-up, the same as on a posted clip', midHold === 1);
  if (await page.evaluate(() => $('#takeprev video').paused)) await page.locator('#takeprev video').click({ position: { x: vb.width / 2, y: 40 } });
  // A long press is never the browser's save-video menu.
  check('    and a long press never brings up the save-video menu', await page.evaluate(() => {
    const ev = new MouseEvent('contextmenu', {bubbles: true, cancelable: true}); $('#takeprev video').dispatchEvent(ev); return ev.defaultPrevented; }));
  // The line from a keyboard: a second at a time.
  const kb = await page.evaluate(() => { const v = $('#takeprev video'), bar = $('#takeprev .prg'); v.pause(); const t = v.currentTime;
    bar.focus(); bar.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true})); return +(v.currentTime - t).toFixed(2); });
  check('    the line takes the arrow keys, a second at a time', Math.abs(kb - 1) < .05, String(kb));
  // A frame at a time, from the speed menu: it stops and steps a thirtieth of a second.
  await page.locator('#takeprev .reel .spd').click();
  const t0 = await page.evaluate(() => $('#takeprev video').currentTime);
  await page.locator('#takeprev .reel .spdm button[aria-label="Forward a frame"]').click();
  const step = await page.evaluate(t => ({d: +($('#takeprev video').currentTime - t).toFixed(3), p: $('#takeprev video').paused}), t0);
  check('    and steps a frame at a time from the speed menu', step.p && Math.abs(step.d - 1 / 30) < .01, JSON.stringify(step));
  await page.evaluate(() => document.querySelectorAll('.reel .spdm').forEach(m => m.remove()));
  await page.locator('#takeprev video').click({ position: { x: vb.width / 2, y: 40 } });
  await page.waitForTimeout(300);
  // Skimming: pressed halfway along the line, the clip is halfway in, and the picture with it.
  const bar = await page.locator('#takeprev .reel .prg').boundingBox();
  await page.mouse.click(bar.x + bar.width / 2, bar.y + bar.height - 3);
  await page.waitForTimeout(700);
  const mid = await page.evaluate(() => ({t: $('#takeprev video').currentTime, d: $('#takeprev video').duration, mt: self.__mt, playing: !$('#takeprev video').paused}));
  check('  pressing the middle of the line goes to the middle, and the picture goes with it', Math.abs(mid.t - mid.d / 2) < 3 && Math.abs(mid.mt - mid.t) < 1 && mid.playing,
    JSON.stringify(mid));
  await page.locator('#takeprev video').click({ position: { x: 150, y: 120 } });
  await page.waitForTimeout(300);
  const held = await page.evaluate(() => ({p: $('#takeprev video').paused, t: $('#takeprev video').currentTime}));
  await page.waitForTimeout(600);
  check('  a tap pauses it, and it stays where it was', held.p && await page.evaluate(t => Math.abs($('#takeprev video').currentTime - t) < .05, held.t));
  await page.locator('#takeprev video').click({ position: { x: 150, y: 120 } });
  const again = await watch(2);
  check('  and another carries on from there, in step', again.every(x => x.dt > .3 && x.df > 3 && x.lag < .5), JSON.stringify(again));
  // To the end at double speed: still moving in the last seconds, and it ends cleanly.
  await page.evaluate(() => { const v = $('#takeprev video'); v.currentTime = v.duration - 8; v.playbackRate = 2; });
  const late = await watch(4);
  const ended = await page.waitForFunction(() => $('#takeprev video').ended, null, { timeout: 15000 }).then(() => true, () => false);
  check('  played all the way to the end, the picture with it', ended && late.slice(0, 3).every(x => x.df > 3 && x.lag < .6), JSON.stringify(late));

  // Posted after all that: the file that goes up is the take, untouched by having been watched.
  await page.locator('#dlg input[name=amount]').fill('20');
  const before = await page.evaluate(() => {
    // What the upload is handed, before it does anything of its own with it (the shrink that
    // was always there): the take, as it came from the camera.
    const was = shrink; self.__handed = null;
    shrink = async (f, cb) => { self.__handed = f; return was(f, cb); };
    return self.__posts.length;
  });
  lastUpload = null;
  await page.locator('#dlg button.primary').click();
  await page.waitForFunction(n => self.__posts.length > n, before, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(500);
  check('posting after watching it back still posts', await page.evaluate(n => self.__posts.length > n, before));
  const handed = await page.evaluate(async () => { const f = self.__handed; if (!f) return null;
    const d = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
    return {n: f.size, sha: [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')}; });
  const sha = (await import('node:crypto')).createHash('sha256').update(LONG).digest('hex');
  check('  and what it posts is the take byte for byte: watching it back changed nothing', !!handed && handed.n === LONG.length && handed.sha === sha && !!lastUpload,
    JSON.stringify(handed));
  await page.waitForTimeout(400);
  check('  and the feed has its clip back once the preview is gone', await page.evaluate(() => !document.querySelector('#takeprev video')
    && !!document.querySelector('#app .reel video.proof[data-go][src]')));
  // A posted clip, playing the same file, held on the same side: the same answer, because it
  // is the same code. Nothing about the posted player was changed to get the preview there.
  await page.evaluate(async () => { const v = document.querySelector('#app .reel video.proof');
    v.scrollIntoView({block: 'center'}); v.muted = true; v.src = URL.createObjectURL(self.__file); v.dataset.go = '1'; await v.play(); });
  await page.waitForTimeout(400);
  const fb = await page.locator('#app .reel video.proof').first().boundingBox();
  await page.mouse.move(fb.x + fb.width * .88, fb.y + fb.height / 2);
  await page.mouse.down(); await page.waitForTimeout(600);
  const pf = await page.evaluate(() => { const v = document.querySelector('#app .reel video.proof'); return {r: v.playbackRate, fast: v.closest('.reel').classList.contains('fast')}; });
  await page.mouse.up(); await page.waitForTimeout(300);
  const pa = await page.evaluate(() => { const v = document.querySelector('#app .reel video.proof'); return {r: v.playbackRate, playing: !v.paused}; });
  check('a posted clip held on a side does exactly what the preview did: 2x, then back, still playing',
    pf.r === 2 && pf.fast && pa.r === 1 && pa.playing, JSON.stringify({pf, pa}));
}); else console.log('  skip  the take preview with a long clip (needs ffmpeg; CI has it)');

// ---- your month's recap, from the feed
// Days 1 to 10 only, so the page's clock is moved to the 5th of this month.
await withPage({ ...NO_WHEEL, initScript: `(() => { const R = Date, t = new R(); t.setDate(5); const off = t - R.now();
  self.Date = class extends R { constructor(...a) { a.length ? super(...a) : super(R.now() + off); } static now() { return R.now() + off; } }; })();` }, async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const from = await page.evaluate(() => {
    const from = recapMonth();
    try { delete localStorage.myRecapDone; } catch (e) {}
    [[2, 40], [3, 25]].forEach(([n, a], i) => { const d = `${from.slice(0, 8)}0${n}`;
      S.totals.push({g: 1, u: 'u1', d, m: 'pushups', n: a});
      S.hist.push({id: 9900 + i, groupId: 1, userId: 'u1', day: d, ts: Date.parse(d), metric: 'pushups', amount: a, path: ''}); });
    render(); return from;
  });
  await page.waitForTimeout(300);
  const month = await page.evaluate(f => monthName(f), from);
  const circle = () => page.evaluate(() => { const b = document.querySelector('#app .stories .s.quota'); if (!b) return null;
    const size = e => { const r = e.getBoundingClientRect(); return [r.width, r.height, r.top].map(Math.round).join(); };
    return {text: b.innerText.trim(), ring: b.querySelector('.rg').className, next: b.previousElementSibling.classList.contains('me'),
      img: b.querySelector('img').naturalWidth > 0, same: size(b.querySelector('.rg')) === size(document.querySelector('#app .stories .s.me .rg')),
      line: !!document.querySelector('#app .myrecap')}; });
  const row = await circle();
  check('the feed offers last month\'s recap as a story from Quota, next to yours and the same size, its ring lit', row && row.text === `${month} recap`
    && row.next && row.img && row.same && /\bnew\b/.test(row.ring) && !row.line, JSON.stringify(row));
  await page.locator('#app .stories .s.quota').click();
  await page.waitForTimeout(400);
  const cover = await page.evaluate(() => { const h = $('#recap .mr-month'), fit = h && h.scrollWidth <= h.clientWidth;
    h.style.fontSize = coverSize('September'); h.textContent = 'September'; fitLine(h);
    return {fit, sept: h.scrollWidth <= h.clientWidth, px: parseFloat(getComputedStyle(h).fontSize), bars: document.querySelectorAll('#recap .bars i').length,
      next: $('#recap .mr-next').textContent, back: !!$('#recap .mr-back'), n: $('#recap .who span').textContent, txt: $('#recap').innerText}; });
  check('  it opens on its cover: the month on one line, Start, no back', cover.fit && cover.next === 'Start' && !cover.back
    && /Your month on Quota/i.test(cover.txt) && /here is what you put in this month\. Tap through it at your own pace\./.test(cover.txt), JSON.stringify(cover));
  check('  September fits a 390px phone on one line, still big', cover.sept && cover.px >= 40, JSON.stringify(cover));
  check('  five screens: cover, totals, biggest moment, awards, and the month ahead',
    cover.bars === 5 && cover.n === `Your ${month} · 1 of 5`, JSON.stringify(cover));
  await page.locator('#recap .mr-next').click();
  const tot = await page.evaluate(() => ({txt: $('#recap').innerText, back: !!$('#recap .mr-back'), on: document.querySelectorAll('#recap .bars i.done').length}));
  check('  Next shows your total, the days, and the tiles, with a way back', /You logged\s*65\s*pushups in 2 days/i.test(tot.txt) && /Posts/.test(tot.txt)
    && /2 days\s*Best streak/.test(tot.txt) && tot.back && tot.on === 2, tot.txt);
  await page.locator('#recap .mr-back').click();
  check('  and Back goes back', await page.evaluate(() => $('#recap .mr-next').textContent === 'Start'));
  const side = async x => { const b = await page.locator('#recap .mr').boundingBox(); await page.mouse.click(b.x + b.width * x, b.y + 30);
    return page.evaluate(() => MR.i); };
  const taps = [await side(.9), await side(.9), await side(.1), await side(.1), await side(.1)];
  check('  a tap on the right goes on and on the left goes back, as in a story', taps.join() === '1,2,1,0,0', taps.join());
  for (let i = 0; i < 4; i++) await page.locator('#recap .mr-next').click();
  const last = await page.evaluate(() => ({txt: $('#recap').innerText, next: $('#recap .mr-next').textContent}));
  check('  the last screen says Done, keeps the month, and shares it', last.next === 'Done' && new RegExp(`Nobody can take ${month} from you\\.`).test(last.txt)
    && /Share recap/.test(last.txt), last.txt);
  const aw = await page.evaluate(() => { MR.i = 3; paintMine(); const a = $('#recap').innerText; MR.d.awards = []; paintMine(); return [a, $('#recap').innerText]; });
  check('  the awards you took, with the group', /Awards you took[\s\S]*Most in one video\s*[^\n]+ · 40 pushups/i.test(aw[0]), aw[0]);
  check('  and with none, a kind word instead', /No awards this time\. \w+ is yours to take\./.test(aw[1]), aw[1]);
  await page.evaluate(() => { MR.i = 4; paintMine(); });
  await page.locator('#recap .mr-next').click();
  await page.waitForTimeout(300);
  const after = await circle();
  check('  Done closes it, and it stays in the row with its ring gone quiet', after && /\bold\b/.test(after.ring)
    && await page.evaluate(() => $('#recap').hidden), JSON.stringify(after));
  await page.locator('#app .stories .s.quota').click();
  check('    to open again', await page.locator('#recap .mr-month').isVisible());
  await page.locator('#recap .who .x').click();
  // Past the 10th the circle goes, and the profile still has it.
  await page.evaluate(() => { const R = Date, off = 15 * 864e5;
    self.Date = class extends R { constructor(...a) { a.length ? super(...a) : super(R.now() + off); } static now() { return R.now() + off; } }; go('profile'); });
  await page.waitForTimeout(300);
  // A new day loads everything again, so the post from last month is put back.
  await page.evaluate(f => { const d = `${f.slice(0, 8)}02`; S.hist.push({id: 9900, groupId: 1, userId: 'u1', day: d, ts: Date.parse(d), metric: 'pushups', amount: 40, path: ''}); render(); }, from);
  check('  after the 10th it is still on your profile', (await page.locator('#app .pf .myrecap').innerText()).trim() === `View your ${month} recap`
    && await page.evaluate(() => recapCircle() === ''));
  await page.locator('#app .pf .myrecap').click();
  check('    and opens from there', await page.locator('#recap .mr-month').isVisible());
});

// ---- eighteen and over
// An account from before the birthday was asked (my_profile says birthday: null) is asked
// once, on a screen of its own with no tab bar. Under 18 saves nothing and signs out.
await withPage({ ...SIGNED_IN, wheel: false, birthday: null }, async page => {
  await settle(page);
  check('an account with no birthday is asked for one, on a screen of its own',
    /One quick thing/.test(await page.innerText('#app')) && /18 and over/.test(await page.innerText('#app'))
    && await page.locator('#app input[name=birthday][required]').count() === 1 && await page.evaluate(() => $('#bar').hidden));
  await page.evaluate(() => { self.__alerts = []; });
  const young = new Date(); young.setFullYear(young.getFullYear() - 18); young.setDate(young.getDate() + 1);
  await page.locator('#app input[name=birthday]').fill(young.toLocaleDateString('en-CA'));
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('  eighteen tomorrow is under 18: nothing saved, told so, and signed out',
    /Quota is for people 18 and over\./.test((await page.evaluate(() => self.__alerts)).join(' '))
    && (await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && 'birthday' in e))).length === 0
    && await page.evaluate(() => me() === null));
});
await withPage({ ...SIGNED_IN, wheel: false, birthday: null, birthdayFails: true }, async page => {
  await settle(page);
  await page.evaluate(() => { self.__alerts = []; });
  await page.locator('#app input[name=birthday]').fill('1990-05-01');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('  a birthday that could not be saved says so and stays on the screen to try again',
    (await page.evaluate(() => self.__alerts)).length === 1 && await page.locator('#app input[name=birthday]').count() === 1
    && await page.locator('#app form button.primary').isEnabled() && await page.evaluate(() => !!me()));
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(500);
  check('  and trying again saves it and goes on into the app',
    (await page.evaluate(() => self.__edits.filter(e => e.table === 'profiles' && e.birthday === '1990-05-01'))).length === 2
    && await page.locator('#app input[name=birthday]').count() === 0 && await page.evaluate(() => me().birthday === '1990-05-01' && !$('#bar').hidden));
});
await withPage({ ...SIGNED_IN, wheel: false, birthday: '1999-01-01' }, async page => {
  await settle(page);
  check('an account with a birthday over 18 is not asked again', await page.locator('#app input[name=birthday]').count() === 0 && await page.evaluate(() => !!me()));
});
await withPage({ ...SIGNED_IN, wheel: false }, async page => {
  await settle(page);
  check('  nor is one whose profile read did not include the column', await page.locator('#app input[name=birthday]').count() === 0 && await page.evaluate(() => !!me()));
});
{
  const kid = new Date(); kid.setFullYear(kid.getFullYear() - 16);
  await withPage({ ...SIGNED_IN, wheel: false, birthday: kid.toLocaleDateString('en-CA') }, async (page, alerts) => {
    await settle(page);
    check('a birthday on file under 18 is signed out and told why',
      await page.evaluate(() => me() === null) && /Quota is for people 18 and over\./.test(alerts.join(' ')), JSON.stringify(alerts));
  });
}
// Apple's age range on an iPhone. An app built before checkAge has no such method, and the
// page treats that as notRequired: nothing extra on screen.
await withNative({ ...SIGNED_IN, wheel: false }, async page => {
  await settle(page);
  check('an iPhone app without checkAge goes on as before', await page.evaluate(() => !S.ageBlock && !!me()));
  check('  the age call is tolerant of anything but a clear answer', await page.evaluate(async () =>
    await nativeAgeStatus(undefined, true) === 'notRequired' && await nativeAgeStatus({}, true) === 'notRequired'
    && await nativeAgeStatus({ checkAge: () => Promise.reject(new Error('UNIMPLEMENTED')) }, true) === 'notRequired'
    && await nativeAgeStatus({ checkAge: () => Promise.resolve({ status: 'maybe' }) }, true) === 'notRequired'
    && await nativeAgeStatus({ checkAge: () => Promise.resolve(undefined) }, true) === 'notRequired'
    && await nativeAgeStatus({ checkAge: () => Promise.resolve({ status: 'minor' }) }, false) === 'notRequired'
    && await nativeAgeStatus({ checkAge: () => Promise.resolve({ status: 'adult' }) }, true) === 'adult'));
});
await withNative({ ...SIGNED_IN, wheel: false, ageStatus: 'adult' }, async page => {
  await settle(page);
  await page.evaluate(() => load());
  await page.waitForTimeout(400);
  check('an adult on an iPhone is asked about once per launch, and nothing shows',
    await page.evaluate(() => __native.quota.filter(q => q.fn === 'checkAge').length) === 1 && await page.evaluate(() => !S.ageBlock && !!me()));
});
await withNative({ ...SIGNED_IN, wheel: false, ageStatus: 'throw' }, async page => {
  await settle(page);
  check('  a checkAge that rejects is notRequired', await page.evaluate(() => !S.ageBlock && !!me()));
});
await withNative({ ...SIGNED_IN, wheel: false, ageStatus: 'minor' }, async page => {
  await settle(page);
  check('a minor on an iPhone is signed out behind a screen with no way past it',
    await page.evaluate(() => S.ageBlock === 'minor' && me() === null) && /Quota is for people 18 and over\./.test(await page.innerText('#app'))
    && await page.locator('#app button').count() === 0);
});
await withNative({ ...SIGNED_IN, wheel: false, ageStatus: 'declined' }, async page => {
  await settle(page);
  check('declining where it is required shows a screen that asks again',
    await page.evaluate(() => S.ageBlock === 'declined') && /Apple needs to share your age range/.test(await page.innerText('#app')));
  await page.evaluate(() => { self.__ages = ['adult']; });
  await page.locator('#app button.primary', { hasText: 'Try again' }).click();
  await page.waitForTimeout(400);
  check('  and Try again that shares goes on into the app', await page.evaluate(() => !S.ageBlock && !!me() && !$('#bar').hidden));
});
await withNative({ ...SIGNED_IN, wheel: false, ageStatus: 'minor' }, async page => {
  await settle(page);
  check('Android never asks Apple', await page.evaluate(() => !S.ageBlock && !!me() && !__native.quota.some(q => q.fn === 'checkAge')));
}, 'android');
// A new account on an iPhone asks right before the setup screen finishes.
await withNative({ session: { user: { id: 'u1' } }, noUsername: true, ageStatus: 'minor' }, async page => {
  await settle(page);
  check('  a new account is not asked before it has filled in the setup screen', await page.evaluate(() => !__native.quota.some(q => q.fn === 'checkAge')));
  await page.locator('#app input[name=display_name]').fill('Ari');
  await page.locator('#app input[name=username]').fill('ari_new');
  await page.locator('#app input[name=birthday]').fill('2000-01-01');
  await page.locator('#app form button.primary').click();
  await page.waitForTimeout(600);
  check('  and a minor there makes no account', await page.evaluate(() => S.ageBlock === 'minor' && me() === null
    && !self.__edits.some(e => e.table === 'profiles' && e.username)));
});

// ---- the streak: the page's own count over the same cases the database is held to.
await withPage(NO_WHEEL, async page => {
  await settle(page);
  const got = await page.evaluate(runInPage, streakCases.map(casePage));
  const off = streakCases.map((c, i) => got[i] === c.want ? '' : `${c.name}: wanted ${c.want}, got ${got[i]}`).filter(Boolean);
  check(`the day streak is right in all ${streakCases.length} of the cases the database answers too`, got.length === streakCases.length && !off.length, off.join('\n        '));
});

// ---- a reply that starts and never finishes, with the real library.
// A Supabase that can be told to stall. It answers the least the app needs to draw a chat
// and a post, keeps what is written to it, and refuses a second row under one client_id, the
// way the unique index in v73 does. `stall` names what is left hanging: headers sent, body not.
const ZED = '00000000-0000-4000-8000-00000000000a', YAN = '00000000-0000-4000-8000-00000000000b';
function fakeSupabase() {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const user = { id: ZED, aud: 'authenticated', role: 'authenticated', email: 'zed@example.com', user_metadata: {}, app_metadata: {} };
  const session = (secs = 3600) => { const exp = Math.floor(Date.now() / 1000) + secs;
    return { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ZED, exp, role: 'authenticated' })}.${b64({ sig: 1 })}`,
      token_type: 'bearer', expires_in: secs, expires_at: exp, refresh_token: 'r', user }; };
  const now = new Date().toISOString(), day = new Date().toLocaleDateString('en-CA');
  const person = (id, username) => ({ id, username, display_name: username, avatar_path: null, bio: null, shown_groups: [], created_at: '2026-01-01T00:00:00Z' });
  const f = { session, stall: [], refuse: null, tokens: 0, hung: 0, rows: { messages: [], comments: [],
    profiles: [person(ZED, 'zed'), person(YAN, 'yan')],
    groups: [{ id: 1, name: 'Crew', quotas: [{ metric: 'pushups', target: 50 }], schedule: 'daily', active_days: [0, 1, 2, 3, 4, 5, 6], created_by: ZED, created_at: '2026-01-01T00:00:00Z' }],
    group_members: [ZED, YAN].map(user_id => ({ group_id: 1, user_id, joined_at: '2026-01-01T00:00:00Z', muted: false })),
    posts: [{ id: 5, group_id: 1, user_id: ZED, metric: 'pushups', amount: 50, video_path: 'a.mp4', day, created_at: now, caption: '' }] } };
  backend = (req, res, p) => {
    const parts = []; req.on('data', c => parts.push(c)); req.on('end', () => {
      const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
      const hang = () => { f.hung++; res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); };
      const what = p.split('/').pop(), writing = req.method === 'POST' && !p.includes('/rpc/');
      if (p === '/auth/v1/token') { f.tokens++; if (f.stall.includes('token')) { if (f.stallOnce) f.stall = []; return hang(); } return send(200, session()); }
      if (p === '/auth/v1/user') return send(200, user);
      if (p === '/auth/v1/settings') return send(200, { external: {} });
      if (p === '/rest/v1/rpc/my_profile') return send(200, { ...f.rows.profiles[0], birthday: '1990-01-01', gender: null, tz: 'UTC', terms_accepted_at: now, terms_version: '2999-01-01' });
      if (p.includes('/rpc/')) return send(200, []);
      if (p.startsWith('/rest/v1/') && writing && f.rows[what] && what !== 'posts') {
        const row = JSON.parse(Buffer.concat(parts).toString());
        if (f.refuse) return send(403, f.refuse);
        if (row.client_id && f.rows[what].some(x => x.client_id === row.client_id)) return send(409, { code: '23505', message: 'duplicate key value violates unique constraint' });
        f.rows[what].push({ id: 100 + f.rows[what].length, created_at: new Date().toISOString(), group_id: null, a: null, b: null, ...row });
        if (f.stall.includes(what)) { f.late = f.rows[what].at(-1); return hang(); }   // it is in; the phone never hears so
        return send(201);
      }
      if (p.startsWith('/rest/v1/')) return send(200, req.method === 'GET'
        // Nor finds it by looking, which the chat does every few seconds, until the stall is over.
        ? (f.rows[what] || []).filter(x => !(f.stall.includes(what) && x === f.late)) : undefined);
      if (p.startsWith('/storage/v1/object/sign')) return send(200, (JSON.parse(Buffer.concat(parts).toString() || '{}').paths || []).map(path => ({ path, signedURL: `/object/sign/${path}?token=t`, error: null })));
      send(200, {});
    });
  };
  return f;
}
async function realApp(page, f) {
  page.setDefaultTimeout(8000);
  await page.addInitScript(s => { if (!localStorage.__began) { localStorage.__began = 1; localStorage['sb-127-auth-token'] = s; } }, JSON.stringify(f.session()));
  await page.goto(`${base}/?local&quick`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => S.me && S.groups.length && !S.booting);
  await page.waitForTimeout(300);
}
const expire = page => page.evaluate(() => { const k = 'sb-127-auth-token', s = JSON.parse(localStorage[k]); s.expires_at = Math.floor(Date.now() / 1000) - 60; localStorage[k] = JSON.stringify(s); });
const say = async (page, text) => { await page.locator('.csend [name=body]').fill(text); await page.locator('.csend button.primary').click(); };

await withPage(null, async page => {
  const f = fakeSupabase();
  await realApp(page, f);
  await page.evaluate(() => openChat('g:1')); await page.waitForTimeout(300);
  await expire(page);
  f.stall = ['token']; f.stallOnce = true;
  await say(page, 'still here');
  await page.waitForFunction(() => S.msgs.some(m => m.body === 'still here' && !m.pending), null, { timeout: 9000 }).catch(() => {});
  check('a login refresh that stalls half way through its reply lets go, and the message sends without a reload',
    f.hung === 1 && f.tokens >= 2 && f.rows.messages.length === 1 && await page.evaluate(() => S.msgs.length === 1 && !S.msgs[0].pending), JSON.stringify([f.hung, f.tokens, f.rows.messages]));
  check('  and nothing on the screen says it did not', await page.locator('.notsent').count() === 0);

  // The refresh never comes back at all, so the message never even leaves.
  await expire(page);
  f.stall = ['token']; f.stallOnce = false;
  await say(page, 'second one');
  await page.waitForSelector('.notsent', { timeout: 6000 }).catch(() => {});
  check('a message with no answer in the time allowed stops looking sent, and keeps its words',
    /second one/.test(await page.innerText('#msgs')) && /Not sent\. Tap to retry\./.test(await page.innerText('#msgs')) && f.rows.messages.length === 1, await page.innerText('#msgs'));
  check('  drawn at full strength, in the red of a thing gone wrong', await page.evaluate(() => { const m = document.querySelector('#msgs .m.failed');
    return !!m && getComputedStyle(m).opacity === '1' && getComputedStyle(document.querySelector('.notsent button')).color === 'rgb(209, 52, 79)'; }));
  f.stall = [];
  await page.locator('.notsent button').first().click();
  await page.waitForFunction(() => S.msgs.filter(m => !m.pending).length === 2, null, { timeout: 9000 }).catch(() => {});
  await page.waitForTimeout(1500);        // time for the first try to come out from behind the lock too
  check('  a tap sends it, once', f.rows.messages.filter(m => m.body === 'second one').length === 1 && await page.locator('.notsent').count() === 0
    && await page.evaluate(() => S.msgs.length === 2 && !S.msgs.some(m => m.pending)), JSON.stringify(f.rows.messages));

  // It got there, and the answer did not get back.
  f.stall = ['messages'];
  await say(page, 'third one');
  await page.waitForSelector('.notsent', { timeout: 6000 }).catch(() => {});
  check('a message that arrived but was never confirmed says so too', await page.locator('.notsent').count() === 1 && f.rows.messages.length === 3);
  f.stall = [];
  await page.locator('.notsent button').first().click();
  await page.waitForFunction(() => !S.msgs.some(m => m.pending), null, { timeout: 6000 }).catch(() => {});
  check('  and trying again does not post it twice', f.rows.messages.length === 3 && await page.locator('#msgs .m').count() === 3 && await page.locator('.notsent').count() === 0, JSON.stringify(f.rows.messages));

  // Two the same are two messages.
  await say(page, 'ha'); await page.waitForTimeout(500); await say(page, 'ha'); await page.waitForTimeout(700);
  check('the same words sent twice on purpose are two messages', f.rows.messages.filter(m => m.body === 'ha').length === 2);

  // Closed before it got out: still there the next time, and still only sent once.
  f.stall = ['token']; await expire(page);
  await say(page, 'after a restart');
  await page.waitForSelector('.notsent', { timeout: 6000 }).catch(() => {});
  f.stall = [];
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => S.me && S.groups.length && !S.booting, null, { timeout: 8000 });
  await page.evaluate(() => openChat('g:1')); await page.waitForTimeout(500);
  check('one that did not send is still there after the app is closed and opened', /after a restart/.test(await page.innerText('#msgs')) && await page.locator('.notsent').count() === 1);
  await page.locator('.notsent button').first().click(); await page.waitForTimeout(900);
  check('  and sends from there', f.rows.messages.filter(m => m.body === 'after a restart').length === 1 && await page.locator('.notsent').count() === 0
    && await page.evaluate(() => !localStorage.unsent));

  // Turned down is not the same as not sent: the words go back in the box.
  f.refuse = { code: '42501', message: 'new row violates row-level security policy' };
  await say(page, 'not allowed'); await page.waitForTimeout(700);
  check('a message the server turns down goes back in the box instead', await page.locator('.csend [name=body]').inputValue() === 'not allowed' && await page.locator('.notsent').count() === 0);
  f.refuse = null;
  // And one can be let go of.
  f.stall = ['messages'];
  await page.locator('.csend [name=body]').fill('');
  await page.evaluate(() => { hideErr(); const w = keepUnsent('m', { group_id: 1, user_id: S.me.id, body: 'never mind' }); w.item.failed = true; S.msgs = [...S.msgs, w.item]; repaintChat('g:1'); });
  await page.locator('.notsent .no').click(); await page.waitForTimeout(200);
  check('  one not sent can be deleted instead', !/never mind/.test(await page.innerText('#msgs')) && await page.evaluate(() => !localStorage.unsent && !UNSENT.length));
  backend = null;
});

await withPage(null, async page => {
  const f = fakeSupabase();
  await realApp(page, f);
  await page.evaluate(() => { openPost(5); }); await page.waitForTimeout(500);
  const box = page.locator('#one .cin [name=body]');
  f.stall = ['comments'];
  await box.fill('good one'); await box.locator('xpath=..').locator('button.primary').click();
  await page.waitForSelector('.notsent', { timeout: 6000 }).catch(() => {});
  check('a comment with no answer says it was not sent, and keeps its words', /good one[\s\S]*Not sent\. Tap to retry\./.test(await page.innerText('#one .clist')));
  await page.locator('#one .cin [name=body]').fill('half typed');
  f.stall = [];
  await page.locator('#one .notsent button').first().click();
  await page.waitForFunction(() => S.comments.length && !S.comments.some(c => c.pending), null, { timeout: 6000 }).catch(() => {});
  check('  a tap finds it had arrived, and leaves the one comment', f.rows.comments.length === 1 && await page.locator('.notsent').count() === 0 && await page.evaluate(() => S.comments.length === 1));
  check('  without touching what is being typed', await page.locator('#one .cin [name=body]').inputValue() === 'half typed');
  check('the time limits are 20 seconds for a request and 25 for a message', /const NET_MS = 20000;/.test(await readFile(join(ROOT, 'index.html'), 'utf8')) && /const SEND_MS = 25000/.test(await readFile(join(ROOT, 'index.html'), 'utf8')));
  backend = null;
});

// The page's own self-check still passes.
await withPage(null, async page => {
  const logs = [];
  page.on('console', m => logs.push(`${m.type()}: ${m.text()}`));
  await page.route('**supabase.co**', r => r.abort());
  await page.goto(`${base}/#test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  check('the #test self-check passes', logs.some(l => l.includes('self-check ok')) && !logs.some(l => /assert/i.test(l)),
    logs.join(' | '));
});

// ---- a foldable, open (v220)
// Told apart by width alone. Nothing is redrawn as the screen changes size, so what was typed
// or filmed is where it was left.
const across = page => page.evaluate(() => {
  const box = s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? { x: Math.round(r.left), r: Math.round(r.right), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null; };
  return { one: box('main .col1 > *'), two: box('main .col2 > *'), todo: box('main .todo'), bar: box('nav') || box('.tabs') || box('.bar'), wide: document.documentElement.scrollWidth <= innerWidth };
});
await withPage(NO_WHEEL, async page => {
  await page.setViewportSize({ width: 382, height: 618 });
  await settle(page);
  await page.evaluate(() => { const m = document.querySelector('main'); m.__same = true; m.firstElementChild.__same = true; });
  const shut = await across(page);
  check('a foldable shut is the phone it was: one column, nothing beside it', !shut.todo && shut.wide, JSON.stringify(shut));
  await page.setViewportSize({ width: 951, height: 669 });
  await page.waitForTimeout(300);
  const open = await across(page);
  check('  open, what is left to do is on the left and the feed on the right', open.todo && open.two && open.one.r <= open.two.x && open.wide, JSON.stringify(open));
  await page.setViewportSize({ width: 669, height: 951 });
  await page.waitForTimeout(300);
  const tall = await across(page);
  check('  and turned round, the same', tall.todo && tall.two && tall.one.r <= tall.two.x && tall.wide, JSON.stringify(tall));
  await page.setViewportSize({ width: 951, height: 669 });
  await page.evaluate(() => quotaFold(465, 0, 20, 669));
  await page.waitForTimeout(150);
  const bent = await across(page);
  check('  half open, neither column is under the hinge', bent.one.r <= 465 && bent.two.x >= 485 && bent.wide, JSON.stringify(bent));
  await page.evaluate(() => groupDlg());
  await page.waitForTimeout(300);
  const d = await page.evaluate(() => { const r = $('#dlg').getBoundingClientRect(); return { open: $('#dlg').open, x: Math.round(r.left), r: Math.round(r.right) }; });
  check('  nor is a sheet', d.open && d.x >= 485 && d.r <= 951, JSON.stringify(d));
  await page.evaluate(() => { dlg(); quotaFold(); });
  await page.waitForTimeout(150);
  check('  flat again there is no hinge to keep clear of', await page.evaluate(() => !document.documentElement.classList.contains('folded')));
  await page.setViewportSize({ width: 382, height: 618 });
  await page.waitForTimeout(300);
  check('  and none of it was drawn again', await page.evaluate(() => { const m = document.querySelector('main'); return m.__same && m.firstElementChild.__same; }));
});
await withPage(NO_WHEEL, async (page, alerts) => {
  await page.setViewportSize({ width: 382, height: 618 });
  await settle(page);
  await camSpy(page);
  await openForm(page);
  await page.waitForTimeout(300);
  await page.locator('#dlg input[name=amount]').fill('37');
  const typed = () => page.evaluate(() => ({ v: document.querySelector('#dlg input[name=amount]')?.value, open: $('#dlg').open }));
  await page.setViewportSize({ width: 951, height: 669 });
  await page.waitForTimeout(300);
  const a = await typed();
  await page.setViewportSize({ width: 382, height: 618 });
  await page.waitForTimeout(300);
  const b = await typed();
  check('opening and shutting mid-post keeps the number that was typed', a.v === '37' && a.open && b.v === '37' && b.open, JSON.stringify([a, b]));
  await page.evaluate(() => { openCam(); });
  await camReady(page);
  await page.setViewportSize({ width: 951, height: 669 });
  await page.waitForTimeout(400);
  const cam = await page.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(), go = r('#camgo'), v = r('#camview');
    return { step: CAM.step, in: go.width > 0 && go.bottom <= innerHeight && go.right <= innerWidth, view: v.width > 0 && v.right <= innerWidth + 1 }; });
  check('  the camera is still running, all of it on the screen', cam.in && cam.view && cam.step !== 'error' && cam.step !== 'starting', JSON.stringify(cam));
  // The phone changing over to its other camera stops the one in hand.
  await page.evaluate(() => { dispatchEvent(new Event('resize')); CAM.stream.getVideoTracks()[0].stop(); camLost(CAM.token); });
  await camReady(page);
  check('  a camera that stops as the phone opens is asked for again, saying nothing', !alerts.length && await page.evaluate(() => $('#camwhy').hidden && CAM.stream?.getVideoTracks()[0].readyState === 'live'));
  await page.evaluate(() => camLost(CAM.token));
  check('  one that stops by itself still says so', await page.evaluate(() => !$('#camwhy').hidden && /stopped/.test($('#camwhy').textContent)));
});

// ---- the Apple and Google buttons, when the first ask got no answer (v220)
await withNative({ session: null, providers: { apple: true, google: true } }, async page => {
  await settle(page);
  const shown = () => page.evaluate(() => [...document.querySelectorAll('#app .oauth')].map(b => b.classList[1]).join());
  check('the App Store app has both buttons', await shown() === 'apple,google', await shown());
  await page.evaluate(() => { self.__f = self.fetch; self.fetch = () => Promise.reject(new TypeError('offline')); S.providers = null; delete localStorage['quota.providers']; return peekProviders(); });
  const none = await shown();
  await page.evaluate(() => { self.fetch = self.__f; });
  await page.waitForTimeout(1600);
  check('  with no signal on the first ask there are none, and they come by themselves after', none === '' && await shown() === 'apple,google', JSON.stringify([none, await shown()]));
  await page.evaluate(() => { self.fetch = () => Promise.reject(new TypeError('offline')); S.providers = null; return peekProviders(); });
  check('  and from then on the last answer is there at once', await shown() === 'apple,google');
});

// Reports arrive a moment after the violation, so give the last ones time to land.
await new Promise(r => setTimeout(r, 500));
{
  const seen = [...new Set(cspReports)];
  check('nothing the app did was blocked by its Content-Security-Policy', !seen.length, seen.slice(0, 10).join('\n        '));
}
await browser.close();
if (chrome) await chrome.close();
server.close();
if (failed) { console.log(`\nFAIL: ${failed} check(s)`); process.exit(1); }
console.log('\nPASS: the app always shows something');
