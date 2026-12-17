// Self-check for message.ts. Run: node --experimental-strip-types message.test.ts
import { stageAt, cardPayload, alertFor, type CardRow } from './message.ts';

const ok = (cond: unknown, msg: string) => { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok  ' + msg); };
const min = 60000;

// ---- the stages, at and either side of every edge
const mid = Date.UTC(2026, 11, 11);
const at = (m: number) => stageAt(mid - m * min, mid);
ok(at(241) === 0 && at(240) === 1 && at(106) === 1, 'stage 1 from 20:00');
ok(at(105) === 2 && at(61) === 2, 'stage 2 from 22:15');
ok(at(60) === 3 && at(31) === 3, 'stage 3 from 23:00');
ok(at(30) === 4 && at(6) === 4, 'stage 4 from 23:30');
ok(at(5) === 5 && at(0.01) === 5, 'stage 5 from 23:55');
ok(at(0) === 0 && at(-10) === 0, 'nothing once midnight has gone');

// ---- time zones: the same local 23:10 is stage 3 wherever it is, with the deadline the
// phone sends (its own midnight) and nothing else
const zoned = (offsetMin: number) => {
  const deadline = Date.UTC(2026, 11, 11) - offsetMin * min;   // local midnight on 11 December
  return stageAt(deadline - 50 * min, deadline);
};
ok([330, -480, 0, 545, -210, 840].every(o => zoned(o) === 3), 'local 23:10 is stage 3 in Kolkata, Los Angeles, London, Kathmandu, St John\'s and Kiritimati');

// ---- the payload
const row: CardRow = { activity_id: 'a', token: 't', event: 'update', stage: 4,
  state: { streak: 14, unit: 'day', left: '20 pushups', crew: 'Sam is done' }, deadline: '2026-12-11T00:00:00Z' };
const now = Date.UTC(2026, 11, 10, 23, 31);
const p = JSON.parse(cardPayload(row, now)).aps;
ok(p.event === 'update' && p.timestamp === now / 1000, 'an update, stamped now');
ok(JSON.stringify(Object.keys(p['content-state']).sort()) === JSON.stringify(['crew', 'done', 'left', 'stage', 'streak', 'unit']),
  '  the content state has exactly the ContentState keys');
ok(p['content-state'].stage === 4 && p['content-state'].done === false && p['content-state'].streak === 14, '  at stage 4, not done, streak carried');
ok(p['stale-date'] === Date.UTC(2026, 11, 11) / 1000 && !('dismissal-date' in p), '  stale at midnight, no dismissal');
ok(p.alert.title === '🚨 30 minutes!' && p.alert.body === "20 pushups to go. Hit record, you've got this 🎥" && !('sound' in p) && p.alert.sound === 'default', '  lighting the screen, with Apple\'s standard sound');

const e = JSON.parse(cardPayload({ ...row, event: 'end' }, now)).aps;
ok(e.event === 'end' && e['content-state'].done === true && e['content-state'].stage === 0, 'an end says done');
ok(e['dismissal-date'] === now / 1000 + 600 && !e.alert, '  goes ten minutes later, and lights nothing');

// Missed (schema v71): midnight came and the goal was not done. Ended at once, not done,
// nothing to light up or sound.
const late = Date.UTC(2026, 11, 11, 0, 1);
const m = JSON.parse(cardPayload({ ...row, event: 'missed', stage: 0 }, late)).aps;
ok(m.event === 'end', 'a missed card is sent to Apple as an end');
ok(m['content-state'].done === false && m['content-state'].stage === 0 && m['content-state'].streak === 14, '  not done, stage 0, the rest carried');
ok(m['dismissal-date'] === late / 1000 && m.timestamp === late / 1000, '  dismissed now: gone from the lock screen at once');
ok(!('alert' in m) && !('sound' in m), '  and no banner, no sound');
ok(!('alert' in JSON.parse(cardPayload({ ...row, event: 'missed', stage: 5 }, late)).aps), '  even if the row still says stage 5');

ok(!JSON.parse(cardPayload({ ...row, stage: 2 }, now)).aps.alert, 'stage 2 has no banner: it is the card appearing');
const st = { streak: 14, unit: 'day', left: '20 pushups' }, none = { streak: 0, unit: 'day', left: '' };
const said = (stage: number, s: typeof st) => { const a = alertFor(stage, s)!; return `${a.title} | ${a.body}`; };
ok(said(3, st) === '⏳ 1 hour left | Keep your 14 day streak alive. 20 pushups to go 🔥', 'stage 3: an hour, the streak and what is left');
ok(said(3, none) === '⏳ 1 hour left | Keep today alive.', '  and with no streak, today');
ok(said(4, none) === "🚨 30 minutes! | Hit record, you've got this 🎥", 'stage 4 with nothing left to name');
ok(said(5, st) === '🔥 5 minutes. Last push! | Post now and your 14 day streak lives on.', 'stage 5 with a streak');
ok(said(5, none) === '🔥 5 minutes. Last push! | Post now and today counts.', 'no streak yet still reads');
ok([3, 4, 5].every(s => alertFor(s, st)!.sound === 'default' && alertFor(s, none)!.sound === 'default'), 'every banner carries the default sound, and nothing but that');
ok([0, 1, 2, 6].every(s => alertFor(s, st) === null), 'no other stage has a banner at all');

// ---- what the app put in the row is not trusted
const bad = JSON.parse(cardPayload({ ...row, state: { streak: '1e9', unit: '<script>', left: 'x'.repeat(5000), crew: 7, extra: 'no' } }, now)).aps['content-state'];
ok(bad.streak === 100000 && bad.unit === 'day' && bad.left.length === 120 && bad.crew === '' && !('extra' in bad), 'a bad state is cut down to the four fields, sane');
ok(JSON.parse(cardPayload({ ...row, state: null }, now)).aps['content-state'].streak === 0, '  and a missing one is all defaults');
ok(cardPayload({ ...row, state: { left: 'é'.repeat(200), crew: '😀'.repeat(200) } }, now).length < 4096, '  and the whole push stays under Apple\'s 4 KB');

console.log('\nall liveactivity message checks passed');
