// node test/static.test.mjs            check the page and the service worker agree
// node test/static.test.mjs --update   accept the current precached files as the new baseline
//
// These are the mistakes that broke the installed app once and would not show up in a
// browser tab, so nothing here needs a browser either. See test/boot.test.mjs for the
// behaviour these files are supposed to have.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const read = f => readFileSync(join(ROOT, f), 'utf8');
const html = read('index.html');
const sw = read('sw.js');

const PRECACHE = JSON.parse(`[${sw.match(/const PRECACHE = \[([\s\S]*?)\];/)[1].replace(/'/g, '"').replace(/,\s*$/, '')}]`);
const VERSION = sw.match(/const VERSION = '([^']+)'/)[1];
const scripts = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);

// 1. Nothing the page cannot start without may come from someone else's server.
// The app used to load supabase-js from a CDN. An installed app is regularly opened
// before the phone has a connection, and every line of index.html depends on that file:
// when it did not arrive the page came up blank with no message at all.
for (const src of scripts) {
  assert.ok(!/^(https?:)?\/\//.test(src), `index.html loads ${src} from another origin. Vendor it under vendor/ instead: an installed app cannot rely on reaching a CDN at launch.`);
}

// 2. Everything the page asks for has to exist, and has to survive being offline.
for (const src of scripts) {
  assert.ok(existsSync(join(ROOT, src)), `index.html loads ${src}, which is not in the repo`);
  assert.ok(PRECACHE.includes(src), `${src} is not in PRECACHE in sw.js. The app cannot start without it, so it must be cached before it is needed.`);
}
for (const p of PRECACHE) {
  if (p === '/') continue;                                 // served as index.html
  assert.ok(existsSync(join(ROOT, p)), `sw.js precaches ${p}, which is not in the repo. It would fail to cache and the app would have nothing to fall back on offline.`);
}

// 2b. The page has to know which build it is. A fault that only happens on somebody's
// phone is unfixable without knowing what they are running, and the only way to be sure
// the two never drift is to check them against each other here.
// Two functions with the same name in one script do not fail: the later one silently
// replaces the earlier everywhere, including where the earlier was meant. It has happened
// (a story's markSeen replaced by the app's own, and a recap's statsView nearly), and the
// only sign was a feature elsewhere quietly breaking. So a name is used once.
{
  const names = [...html.matchAll(/^(?:async )?function (\w+)\s*\(/gm)].map(m => m[1]);
  const twice = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  assert.deepEqual(twice, [], `index.html declares ${twice.join(', ')} more than once. The last one wins everywhere, so rename one.`);
}
const BUILD = (html.match(/const BUILD = '([^']+)'/) || [])[1];
assert.equal(BUILD, VERSION,
  `index.html says BUILD '${BUILD}' but sw.js says VERSION '${VERSION}'. They name the same build, and the page reports BUILD when something goes wrong, so a mismatch sends people chasing the wrong version.`);

// 2c. The manifest is what decides whether this can be installed, and whether a store
// packager (PWABuilder and friends) will take it. Every requirement it has to meet is
// mechanical, so none of them should ever be checked by hand.
const mf = JSON.parse(read('manifest.json'));
assert.ok(/<link[^>]+rel="manifest"[^>]+href="\/manifest\.json"/.test(html),
  'index.html does not link /manifest.json. Nothing is installable without it.');
for (const k of ['id', 'name', 'short_name', 'start_url', 'scope', 'display', 'background_color', 'theme_color']) {
  assert.ok(mf[k], `manifest.json has no ${k}. PWABuilder treats it as required.`);
}
assert.equal(mf.display, 'standalone', 'manifest display must be standalone to install as an app');
assert.ok(mf.short_name.length <= 12, `short_name "${mf.short_name}" is what fits under a home screen icon; keep it short`);

// Every icon it promises has to exist, be a PNG, and actually be the size it claims —
// a manifest that names a file that is not there fails a packager outright.
const png = f => { const b = readFileSync(join(ROOT, f)); assert.ok(b.subarray(1, 4).toString() === 'PNG', `${f} is not a PNG`);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };
for (const ic of mf.icons) {
  const f = ic.src.replace(/^\//, '');
  assert.ok(existsSync(join(ROOT, f)), `manifest.json names ${ic.src}, which is not in the repo`);
  const { w, h } = png(f);
  assert.equal(`${w}x${h}`, ic.sizes, `${ic.src} says ${ic.sizes} but is ${w}x${h}`);
  assert.ok(PRECACHE.includes(ic.src), `${ic.src} is not in PRECACHE, so an installed app would have no icon offline`);
}
const has = (size, purpose) => mf.icons.some(i => i.sizes === size && (i.purpose || 'any').split(' ').includes(purpose));
for (const size of ['192x192', '512x512']) {
  assert.ok(has(size, 'any'), `manifest.json has no ${size} icon. Both 192 and 512 are required to install.`);
  assert.ok(has(size, 'maskable'), `manifest.json has no ${size} maskable icon. Without one Android crops the square icon into its adaptive shape and takes the corners with it.`);
}

// Screenshots drive the install dialog on Android and the packager's report. They are not
// precached — they are read once, at install, and four phone screenshots would be several
// megabytes of offline cache nobody benefits from.
const shots = mf.screenshots || [];
assert.ok(shots.length, 'manifest.json has no screenshots. PWABuilder asks for them, and Chrome falls back to the plain install prompt without them.');
const ratios = new Set();
for (const sh of shots) {
  const f = sh.src.replace(/^\//, '');
  assert.ok(existsSync(join(ROOT, f)), `manifest.json names ${sh.src}, which is not in the repo`);
  const { w, h } = png(f);
  assert.equal(`${w}x${h}`, sh.sizes, `${sh.src} says ${sh.sizes} but is ${w}x${h}`);
  assert.equal(sh.form_factor, 'narrow', `${sh.src} needs form_factor narrow, or Chrome will not use it on a phone`);
  assert.ok(sh.label, `${sh.src} has no label`);
  // Chrome's own limits: nothing over 3840px, and never more than 2.3 times as long as
  // it is wide, or it declines to show any of them.
  assert.ok(Math.max(w, h) <= 3840, `${sh.src} is ${w}x${h}; Chrome ignores screenshots over 3840px`);
  assert.ok(Math.max(w, h) / Math.min(w, h) <= 2.3, `${sh.src} is ${(Math.max(w, h) / Math.min(w, h)).toFixed(2)}:1; Chrome ignores anything past 2.3:1`);
  ratios.add((w / h).toFixed(3));
  assert.ok(!PRECACHE.includes(sh.src), `${sh.src} is precached. Screenshots are read once at install; caching them offline costs megabytes for nothing.`);
}
assert.equal(ratios.size, 1, `the screenshots are not all the same shape (${[...ratios].join(', ')}). Chrome shows a set only when every narrow screenshot matches.`);

// iOS does not read the manifest for any of this.
assert.ok(/<link[^>]+rel="apple-touch-icon"/.test(html), 'no apple-touch-icon: iOS would use a screenshot of the page as the home screen icon');
assert.ok(/name="apple-mobile-web-app-capable"[^>]+content="yes"/.test(html), 'without apple-mobile-web-app-capable, iOS opens the home screen icon in Safari chrome');
const vp = /<meta name="viewport" content="([^"]+)"/.exec(html);
assert.ok(vp, 'no viewport meta');
assert.ok(/width=device-width/.test(vp[1]), 'viewport must be width=device-width');
assert.ok(/viewport-fit=cover/.test(vp[1]), 'viewport needs viewport-fit=cover, or a standalone app leaves bars around the notch');

// 3. Changing a precached file without bumping VERSION leaves installed apps on the old
// copy indefinitely, which is how a fix can look deployed and still not reach anyone.
const digest = createHash('sha256')
  .update(PRECACHE.map(p => readFileSync(join(ROOT, p === '/' ? 'index.html' : p))).reduce((a, b) => Buffer.concat([a, b])))
  .digest('hex').slice(0, 16);
const LOCK = '../test/precache.lock';
const lock = existsSync(join(ROOT, LOCK)) ? JSON.parse(read(LOCK)) : null;

if (process.argv.includes('--update')) {
  writeFileSync(join(ROOT, LOCK), JSON.stringify({ version: VERSION, digest }, null, 2) + '\n');
  console.log(`updated ${LOCK}: ${VERSION} ${digest}`);
} else {
  assert.ok(lock, `${LOCK} is missing. Run: node test/static.test.mjs --update`);
  // The lock has to match exactly, so that recording a change is a deliberate step and
  // a later change cannot hide behind a bump someone already made.
  if (digest !== lock.digest) {
    assert.notEqual(VERSION, lock.version,
      `A precached file changed but VERSION in sw.js is still '${VERSION}'. Installed apps would go on serving the old copy, so the change would look deployed without reaching anyone. Bump VERSION, then run: node test/static.test.mjs --update`);
  }
  assert.deepEqual({ version: VERSION, digest }, lock,
    `sw.js and ${LOCK} disagree. If the change is intended, run: node test/static.test.mjs --update`);
}

// 4. Every $('#id') in the page has to name an element the page actually has. Deleting a
// dialog is a one-line edit and leaving one guard behind that still asks it a question is
// a TypeError on a path nobody runs in a test — removing the camera left `$('#cam').open`
// in the handler for a finger touching the screen, so every touch threw and a working app
// wore an error bar it could not clear.
const page = read('index.html');
const have = new Set([...page.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
const want = [...new Set([...page.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map(m => m[1]))];
const gone = want.filter(id => !have.has(id));
assert.deepEqual(gone, [], `index.html asks for ${gone.join(', ')}, which no element in it has.`);

// 5. Quota is for people 18 and over. No line anybody agrees to, or reads on the website,
// still says 13.
for (const f of ['index.html', '../site/terms.html', '../site/privacy.html', '../site/what.html', '../site-src/site.html']) {
  const t = read(f);
  assert.ok(!/13 or older|under 13|13 and over|\bthirteen\b/i.test(t), `${f} still gives the old minimum age of 13`);
}
assert.ok(/You must be 18 or older\./.test(page) && /not for anyone under 18\./.test(page) && /18 or older to use Quota/.test(page) && /you're 18 or older/.test(page),
  'the terms, the privacy policy and the sign-up line say 18');
console.log('PASS: page and service worker agree');

// Nobody using the app should ever read developer language: a table name, the database
// company, "run the v39 block". The privacy policy names the companies that hold data,
// which it has to, and comments are for whoever reads the code; everything else is
// something a person could see.
{
  const ui = html
    .replace(/const LEGAL = \{[\s\S]*?\n\};/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l) && !/console\.(assert|error|warn|log)\(/.test(l))   // the self-check and the console are not the screen
    .map(l => l.replace(/\s\/\/\s.*$/, '')).join('\n');
  for (const bad of [/schema\.sql/i, /\bSupabase\b/, /block of/i, /supabase-js did not/i, /Service worker did not/]) {
    const at = ui.search(bad);
    assert.ok(at < 0, `A string a person could see says ${bad}: "${ui.slice(Math.max(0, at - 60), at + 60).replace(/\s+/g, ' ')}". Say it in Quota's words instead (friendlyError).`);
  }
}
console.log('PASS: nothing a person can see talks like a developer');
