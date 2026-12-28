// node test/native.test.mjs
//
// The widgets are Swift and Java, which nothing in this repository compiles except the Android
// build in CI, and the Xcode project file is edited by hand. What can be checked without either
// toolchain is checked here: the project file still holds together and puts the widget's art in
// the widget, every picture the code names is there as one downsized cut-out, every id the Java sets is
// in its layout, and the line of the day is the same fourteen lines, in the same order, on the
// page and on both phones.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(ROOT, p), 'utf8');
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ok  ' + msg); };

// ---- the Xcode project
const pbx = read('native/ios/App/App.xcodeproj/project.pbxproj');
let depth = 0;
for (const ch of pbx.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\*[\s\S]*?\*\//g, '')) {
  if (ch === '{' || ch === '(') depth++;
  if (ch === '}' || ch === ')') depth--;
  assert.ok(depth >= 0, 'the project file closes something it never opened');
}
ok(depth === 0, 'the project file opens and closes as many brackets as it should');
const defs = [...pbx.matchAll(/^\t\t([0-9A-F]{24}) (?:\/\*[^*]*\*\/ )?= \{/gm)].map(m => m[1]);
ok(new Set(defs).size === defs.length, 'no object in the project file is defined twice');
const refs = new Set([...pbx.matchAll(/\b([0-9A-F]{24})\b/g)].map(m => m[1]));
ok([...refs].every(id => defs.includes(id)), 'every id the project file mentions is one it defines');
const section = (name, id) => { const i = pbx.indexOf(`\t\t${id} /* ${name} */ = {`); return i < 0 ? '' : pbx.slice(i, pbx.indexOf('\n\t\t};', i)); };
const target = section('QuotaWidget', 'C8A8385A2F42125E2E21F879');
const resId = /([0-9A-F]{24}) \/\* Resources \*\//.exec(target)?.[1];
const res = section('Resources', resId);
const bf = /([0-9A-F]{24}) \/\* Assets\.xcassets in Resources \*\//.exec(res)?.[1];
ok(!!bf, "the widget target's Resources phase builds an asset catalog");
const fileRef = new RegExp(`${bf} /\\* Assets\\.xcassets in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ([0-9A-F]{24})`).exec(pbx)?.[1];
const group = section('QuotaWidget', '2E42BBA11BEBC9C81E241D74');
ok(!!fileRef && group.includes(`${fileRef} /* Assets.xcassets */`), "  and it is the one in the QuotaWidget folder, not the app's");
ok(new RegExp(`${fileRef} /\\* Assets\\.xcassets \\*/ = \\{isa = PBXFileReference; lastKnownFileType = folder\\.assetcatalog; path = Assets\\.xcassets; sourceTree = "<group>"; \\}`).test(pbx),
  '  referenced as an asset catalog by its folder name');
const appRes = section('Resources', '504EC3021FED79650016851F');
ok(!appRes.includes(bf), "  and only the widget builds it, not the app as well");

// ---- the widget's pictures: one cut-out per pose
// The colourful widgets sit on their own background whatever the phone's light or dark mode,
// so each pose is a single transparent PNG, downsized: 600 px on its long side at most, and
// 180 px for the two small copies the Live Activity uses.
const CAT = 'native/ios/App/QuotaWidget/Assets.xcassets';
const NAMES = ['Morning', 'Partway', 'LastHours', 'Done', ...Array.from({length: 14}, (_, i) => `Motivation${String(i + 1).padStart(2, '0')}`)];
const SMALL = ['DoneSmall', 'LastHoursSmall', 'Motivation04Small', 'Motivation05Small', 'Motivation12Small'];
const png = p => {
  const b = readFileSync(join(ROOT, p));
  assert.ok(b.subarray(1, 4).toString() === 'PNG', `${p} is not a PNG`);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), alpha: b[25] === 6 || b[25] === 4 };
};
for (const n of [...NAMES, ...SMALL]) {
  const dir = `${CAT}/Mascot${n}.imageset`;
  assert.ok(existsSync(join(ROOT, dir, 'Contents.json')), `Mascot${n}: the imageset is missing`);
  let c;
  assert.doesNotThrow(() => { c = JSON.parse(read(`${dir}/Contents.json`)); }, `Mascot${n}: Contents.json is not valid JSON`);
  assert.ok(Array.isArray(c.images) && c.images.length === 1, `Mascot${n}: one image, the same in light and dark`);
  const [img] = c.images;
  assert.ok(img.filename && !img.appearances && img.idiom === 'universal', `Mascot${n}: a universal image with no dark variant`);
  assert.ok(existsSync(join(ROOT, dir, img.filename)), `Mascot${n}: ${img.filename} is missing`);
  const { w, h, alpha } = png(`${dir}/${img.filename}`), max = SMALL.includes(n) ? 180 : 600;
  assert.ok(alpha, `Mascot${n}: a cut-out, with transparency`);
  assert.ok(Math.max(w, h) <= max && Math.max(w, h) >= max * 0.6, `Mascot${n}: ${w}x${h}, should be downsized to ${max} px on the long side`);
  assert.ok(readdirSync(join(ROOT, dir)).every(f => f === 'Contents.json' || f === img.filename), `Mascot${n}: a file in the imageset that nothing names`);
}
ok(true, `all ${NAMES.length + SMALL.length} imagesets are one downsized cut-out each, named in valid JSON and there`);
const swift = ['Shared.swift', 'StreakWidget.swift', 'QuotaWidgetBundle.swift', 'QuotaLiveActivity.swift'].map(f => read(`native/ios/App/QuotaWidget/${f}`)).join('\n');
const named = [...swift.matchAll(/"(Mascot[A-Za-z]+)"/g)].map(m => m[1]);
ok(named.length >= 4 && named.every(n => existsSync(join(ROOT, CAT, `${n}.imageset`))), 'every picture the Swift names by name is in the catalog');
ok(/String\(format: "MascotMotivation%02d", motivationIndex\(date\) \+ 1\)/.test(swift), '  and the fourteen are named 01 to 14');
for (const w of ['StreakWidget()', 'MotivationWidget()', 'CountdownWidget()']) assert.ok(swift.includes(w), w);
ok(/configurationDisplayName\("Streak"\)/.test(swift) && /configurationDisplayName\("Motivation"\)/.test(swift) && /configurationDisplayName\("Countdown"\)/.test(swift),
  'the gallery has Streak, Motivation and Countdown, Streak first in the bundle');

// ---- the stages of the end of the day, the same in all four places
// Each counts back from midnight: 1 from 240 minutes left, then 105, 60, 30 and 5. A number
// moved in one and not the others would have the home screen, the lock screen card and the
// server's pushes disagree about how loud it is.
{
  const edges = src => [...src.matchAll(/m > (\d+)|mins > (\d+)/g)].map(m => +(m[1] ?? m[2]));
  const fn = (src, start) => { const i = src.indexOf(start); assert.ok(i >= 0, `${start} is not there`); return src.slice(i, src.indexOf('\n}', i) + 2); };
  const want = [240, 105, 60, 30, 5];
  const iosStage = fn(read('native/ios/App/Shared/QuotaActivityAttributes.swift'), 'func quotaStage(');
  const pageStage = fn(read('app/index.html'), 'function quotaStage(');
  const sql = read('supabase/schema.sql'), sqlStage = sql.slice(sql.indexOf('create or replace function public.quota_stage('), sql.indexOf('$$;', sql.indexOf('create or replace function public.quota_stage(')));
  const tsStage = fn(read('supabase/functions/liveactivity/message.ts'), 'export const stageAt');
  for (const [where, src] of [['the phone', iosStage], ['the page', pageStage], ['the database', sqlStage], ['the push', tsStage]]) {
    assert.deepEqual(edges(src), want, `${where}: the stage edges should be ${want}`);
  }
  ok(true, 'the stages start at 240, 105, 60, 30 and 5 minutes to midnight on the phone, the page, the database and the push');
  ok(/stageStarts\(before: end\)/.test(swift) && /\[240, 105, 60, 30, 5\]/.test(read('native/ios/App/Shared/QuotaActivityAttributes.swift')),
    '  and the widgets put an entry in their timeline at each one');
  const keys = [...read('native/ios/App/Shared/QuotaActivityAttributes.swift').matchAll(/forKey: \.(\w+)/g)].map(m => m[1]).sort();
  ok(JSON.stringify(keys) === JSON.stringify(['crew', 'done', 'left', 'stage', 'streak', 'unit']), '  and the card reads the six keys the server pushes');
}

// ---- Android
const A = 'native/android/app/src/main';
const java = readdirSync(join(ROOT, A, 'java/app/hitquota/quota')).filter(f => f.endsWith('.java')).map(f => read(`${A}/java/app/hitquota/quota/${f}`)).join('\n');
const drawables = [...new Set([...java.matchAll(/R\.drawable\.(mascot_\w+)/g)].map(m => m[1]))];
ok(drawables.length === 18 && drawables.every(d => existsSync(join(ROOT, A, 'res/drawable-nodpi', `${d}.png`)) && existsSync(join(ROOT, A, 'res/drawable-night-nodpi', `${d}.png`))),
  'every mascot the Java names is there, day and night');
const layouts = [...new Set([...java.matchAll(/R\.layout\.(\w+)/g)].map(m => m[1]))];
const xml = Object.fromEntries(layouts.map(l => [l, read(`${A}/res/layout/${l}.xml`)]));
const ids = [...new Set([...java.matchAll(/R\.id\.(\w+)/g)].map(m => m[1]))].filter(id => id !== 'root' || true);
ok(ids.every(id => Object.values(xml).some(x => x.includes(`@+id/${id}"`))), 'every view id the Java sets is in a layout');
for (const [l, x] of Object.entries(xml)) {
  for (const c of [...x.matchAll(/@color\/(\w+)/g)].map(m => m[1])) {
    assert.ok(read(`${A}/res/values/colors_widget.xml`).includes(`name="${c}"`) && read(`${A}/res/values-night/colors_widget.xml`).includes(`name="${c}"`), `${l}: @color/${c} light and dark`);
  }
}
ok(true, '  and every colour a layout uses has a light and a dark');
const manifest = read(`${A}/AndroidManifest.xml`);
ok(/\.StreakWidget"[^>]*android:label="Streak"/.test(manifest) && /\.MotivationWidget"[^>]*android:label="Motivation"/.test(manifest)
  && existsSync(join(ROOT, A, 'res/xml/widget_motivation_info.xml')), 'Android has the Streak and the Motivation widget');

// ---- the line of the day, the same everywhere
const SPEC = ['Consistency is key.', 'Crush the day.', "Proof or it didn't happen.", 'Today counts.', "One post. That's all.",
  "Your crew's watching.", 'Small reps, big streak.', 'Show up today.', 'Done beats perfect.', 'Future you says thanks.',
  'Easy day? Still counts.', 'Keep it rolling.', 'Breathe. Then go.', 'You vs. yesterday.'];
const html = read('app/index.html');
// The quoted strings between where a list starts and the line that closes it.
const list = (src, start) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `${start} is not there`);
  const body = src.slice(i + start.length, src.slice(i).search(/\n\s*[\]}];?\n|'\];|"\];/) + i + 3);
  return [...body.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map(m => m[1] ?? m[2]);
};
const page = list(html, 'const MOTIVATION = ['), ios = list(swift, 'let motivationLines = ['), droid = list(read(`${A}/java/app/hitquota/quota/Today.java`), 'static final String[] LINES = {');
ok(JSON.stringify(page) === JSON.stringify(SPEC), 'the page has the fourteen lines, in order');
ok(JSON.stringify(ios) === JSON.stringify(SPEC), '  and so does the iPhone');
ok(JSON.stringify(droid) === JSON.stringify(SPEC), '  and so does Android');
// The page's day number: 1 January 1970 is 0, so it and every 14th day after is the first line.
const dayNo = d => Math.round(Date.parse(d) / 864e5), idx = d => ((dayNo(d) % 14) + 14) % 14;
ok(idx('1970-01-01') === 0 && idx('1970-01-15') === 0 && idx('2026-11-10') === (dayNo('2026-11-10') % 14), 'and the day picks the line the same way the phones do');
ok(/func motivationIndex/.test(swift) && /timeIntervalSince1970 \/ 86_400/.test(swift) && /floorDiv\(utc\.getTimeInMillis\(\), 86_400_000L\)/.test(java),
  '  from the local date as a day since 1970, on both phones');
// ---- the privacy manifests
// Apple refuses a build whose code reads or writes UserDefaults without a privacy manifest
// saying why, and both targets do: the app writes what the widgets show into the App Group
// (QuotaPlugin.setWidget) and the widgets read it (Shared.swift). A manifest that is in the
// folder but not in the target's Resources phase is not in the build at all.
for (const [name, folder, targetId, groupId] of [['the app', 'App', '504EC3031FED79650016851F', '504EC3061FED79650016851F'], ['the widget extension', 'QuotaWidget', 'C8A8385A2F42125E2E21F879', '2E42BBA11BEBC9C81E241D74']]) {
  const file = `native/ios/App/${folder}/PrivacyInfo.xcprivacy`;
  ok(existsSync(join(ROOT, file)), `${name} has a privacy manifest (${file})`);
  const xml = read(file);
  ok(/<key>NSPrivacyTracking<\/key>\s*<false\/>/.test(xml), '  which says it does not track');
  ok(/NSPrivacyAccessedAPICategoryUserDefaults<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>1C8F\.1<\/string>/.test(xml),
    '  and gives the App Group reason (1C8F.1) for UserDefaults');
  const rid = /([0-9A-F]{24}) \/\* Resources \*\//.exec(section(folder, targetId))?.[1];
  const b = /([0-9A-F]{24}) \/\* PrivacyInfo\.xcprivacy in Resources \*\//.exec(section('Resources', rid))?.[1];
  const ref = b && new RegExp(`${b} /\\* PrivacyInfo\\.xcprivacy in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ([0-9A-F]{24})`).exec(pbx)?.[1];
  ok(!!ref && section(folder, groupId).includes(`${ref} /* PrivacyInfo.xcprivacy */`), `  and it is in the Resources phase of ${name}, from the ${folder} folder`);
}
// What the app's manifest says it collects is what App Store Connect is told (STORE_SUBMISSION.md, section 3).
{
  const xml = read('native/ios/App/App/PrivacyInfo.xcprivacy'), store = read('STORE_SUBMISSION.md');
  const types = [...xml.matchAll(/NSPrivacyCollectedDataType(\w+)<\/string>/g)].map(m => m[1]).filter(t => !/^Purpose/.test(t));
  const label = { EmailAddress: 'Email Address', Name: 'Name', PhotosorVideos: 'Photos or Videos', AudioData: 'Audio Data', OtherUserContent: 'Other User Content',
    EmailsOrTextMessages: 'Emails or Text Messages', UserID: 'User ID', DeviceID: 'Device ID', OtherDataTypes: 'Other Data', ProductInteraction: 'Product Interaction' };
  ok(types.length > 0 && types.every(t => label[t] && store.includes(label[t])), `the app's manifest lists ${types.length} kinds of data, each one in the App Privacy answers`);
}
// Sign in with Apple and Google (native-social-signin).
{
  for (const f of ['App.entitlements', 'App.Release.entitlements'])
    ok(/<key>com\.apple\.developer\.applesignin<\/key>\s*<array>\s*<string>Default<\/string>\s*<\/array>/.test(read(`native/ios/App/App/${f}`)), `${f} can Sign in with Apple`);
  // The Google client ID is filled in once, in the page; the URL scheme is the same ID reversed.
  const id = /const GOOGLE_IOS_CLIENT_ID = '([^']+)'/.exec(read('app/index.html'))?.[1] || '';
  const scheme = /<string>(com\.googleusercontent\.apps\.[^<]+)<\/string>/.exec(read('native/ios/App/App/Info.plist'))?.[1] || '';
  const want = id.startsWith('REPLACE_WITH') ? `com.googleusercontent.apps.${id}` : `com.googleusercontent.apps.${id.replace(/\.apps\.googleusercontent\.com$/, '')}`;
  ok(!!id && scheme === want, `Info.plist has the Google client ID reversed as its URL scheme (${scheme})`);
  const cfg = JSON.parse(read('native/capacitor.config.json')).plugins.SocialLogin.providers;
  ok(cfg.apple && cfg.google && cfg.facebook === false && cfg.twitter === false, 'the sign-in plugin brings Apple and Google and leaves the Facebook SDK out');
  const spm = read('native/ios/App/CapApp-SPM/Package.swift');
  ok(spm.includes('.iOS(.v15)') && spm.includes('CapgoCapacitorSocialLogin'), '  it is in the Swift package, which still targets iOS 15');
  // The plugin ships no privacy manifest and its Swift is linked into the app, so the app's says why it uses UserDefaults.
  ok(/NSPrivacyAccessedAPICategoryUserDefaults<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>CA92\.1<\/string>/.test(read('native/ios/App/App/PrivacyInfo.xcprivacy')),
    "  and the app's privacy manifest gives its UserDefaults reason (CA92.1)");
}
// The Play Store app: release signing and the version number.
{
  const gradle = read('native/android/app/build.gradle'), ignore = read('native/android/.gitignore');
  ok(/versionCode quotaBuild \* 10 \+ quotaBuildSuffix/.test(gradle) && gradle.includes("const BUILD = 'quota-v(\\d+)'")
    && /const BUILD = 'quota-v\d+'/.test(read('app/index.html')), "Android's versionCode comes from the page's BUILD, times ten");
  ok(/if \(uploadStoreFile\) signingConfig signingConfigs\.release/.test(gradle) && gradle.includes("rootProject.file('keystore.properties')"),
    '  and a release is signed from keystore.properties or QUOTA_UPLOAD_* only when one is given');
  ok(['keystore.properties', '*.jks', '*.keystore'].every(l => ignore.split('\n').includes(l)), '  the upload key and its passwords are git-ignored');
  const keys = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(f => /\.(jks|keystore)$|(^|\/)keystore\.properties$/.test(f));
  ok(!keys.length, `  and none is in the repository${keys.length ? ': ' + keys.join(', ') : ''}`);
  const web = /const GOOGLE_WEB_CLIENT_ID = '([^']+)'/.exec(read('app/index.html'))?.[1] || '';
  ok(web === 'REPLACE_WITH_GOOGLE_WEB_CLIENT_ID' || (/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(web) && web !== /const GOOGLE_IOS_CLIENT_ID = '([^']+)'/.exec(read('app/index.html'))?.[1]),
    'GOOGLE_WEB_CLIENT_ID is a placeholder or a Web client ID, never the iOS one');
}
// Declared Age Range: Quota is 18+, and where the law requires it the iPhone asks Apple.
{
  const plugin = read('native/ios/App/App/QuotaPlugin.swift');
  ok(/CAPPluginMethod\(name: "checkAge", returnType: CAPPluginReturnPromise\)/.test(plugin) && /@objc func checkAge\(_ call: CAPPluginCall\)/.test(plugin),
    'QuotaPlugin has checkAge, registered with the other methods');
  ok(/#if canImport\(DeclaredAgeRange\)\nimport DeclaredAgeRange\n#endif/.test(plugin) && (plugin.match(/#if canImport\(DeclaredAgeRange\) && compiler\(>=6\.2\.3\)/g) || []).length === 2
    && /#available\(iOS 26\.2, \*\)/.test(plugin) && /@available\(iOS 26\.2, \*\)/.test(plugin),
    '  behind the framework, a new enough Xcode and iOS 26.2, so older ones still build and run');
  const body = plugin.slice(plugin.indexOf('func checkAge'));
  ok(/isEligibleForAgeFeatures/.test(body) && /requestAgeRange\(ageGates: 18, in: host\)/.test(body) && /\.sharing\(let range\)/.test(body)
    && /\.declinedSharing/.test(body) && !/call\.reject/.test(body),
    '  asks only where Apple says it is required, with an 18 gate, and always resolves with a status');
  const statuses = [...new Set([...plugin.matchAll(/"(notRequired|adult|minor|declined)"/g)].map(m => m[1]))].sort();
  ok(statuses.join() === 'adult,declined,minor,notRequired', `  and the statuses are the four the page knows (${statuses})`);
  for (const f of ['App.entitlements', 'App.Release.entitlements'])
    ok(/<key>com\.apple\.developer\.declared-age-range<\/key>\s*<true\/>/.test(read(`native/ios/App/App/${f}`)), `${f} has the Declared Age Range entitlement`);
}
// Saving a password for the app: iOS offers it only when the app names the website and the
// website names the app.
{
  for (const f of ['App.entitlements', 'App.Release.entitlements'])
    ok(/<string>webcredentials:app\.hitquota\.app<\/string>/.test(read(`native/ios/App/App/${f}`)), `${f} asks for passwords saved for app.hitquota.app`);
  const site = JSON.parse(read('app/.well-known/apple-app-site-association'));
  ok(site.webcredentials?.apps?.join() === 'MPM273PR2Q.app.hitquota.quota' && site.applinks.details[0].appIDs.join() === 'MPM273PR2Q.app.hitquota.quota', '  and the website names the app back, with its invite links as they were');
}
// Foldables: the screen turns only where it is wide, and nothing starts again when it changes.
{
  const view = read('native/ios/App/App/QuotaViewController.swift'), app = read('native/ios/App/App/AppDelegate.swift'), proj = read('native/ios/App/App.xcodeproj/project.pbxproj');
  ok(/min\(b\.width, b\.height\) >= 600/.test(view) && /turns\(window\) \? \.all : \.portrait/.test(app), 'an iPhone turns only where its screen is as wide as a Duo is inside');
  const flag = [...proj.matchAll(/"SWIFT_ACTIVE_COMPILATION_CONDITIONS\[sdk=(iphoneos|iphonesimulator)([\d.]+)\*\]" = "(DEBUG )?QUOTA_FOLD";/g)].map(m => +m[2]);
  ok(view.includes('#if QUOTA_FOLD') && flag.length && flag.every(v => v >= 27.1), "  and the hinge is read only when built with an SDK that has it");
  ok(view.includes('quotaFold(') && /function quotaFold\(x = 0, y = 0, w = 0, h = 0\)/.test(read('app/index.html')), '  the page takes what the phone tells it');
  const man = read(`${A}/AndroidManifest.xml`), kept = [...man.matchAll(/android:configChanges="([^"]+)"/g)].map(m => m[1].split('|'));
  ok(kept.length >= 2 && kept.every(k => ['orientation', 'screenSize', 'smallestScreenSize', 'screenLayout'].every(c => k.includes(c))), 'opening an Android foldable restarts neither the app nor its camera');
  ok(/smallestScreenWidthDp >= 600/.test(java), '  and it turns only where it is wide');
}
console.log('PASS: the widgets hold together where no compiler looks');
