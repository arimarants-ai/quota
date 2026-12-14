// node --experimental-strip-types supabase/functions/wheelday/message.test.ts
import assert from 'node:assert/strict';
import { endOfDayFor, remindersFor, noticeFor, pick, NOTICE_META, SPIN_TITLE, type Due, type Notice } from './message.ts';

// Some of these are about what a sentence must and must not carry rather than its exact
// wording, which is a thing worth being able to change without editing a test.
const ok = (cond: boolean, msg: string, saw = '') => {
  if (!cond) throw new Error(`FAIL ${msg}${saw ? `\n  saw: ${saw}` : ''}`);
  console.log('  ok  ' + msg);
};

const due = (user_id: string, wheel_name: string, group_name: string): Due => ({ user_id, wheel_name, group_name });

// One wheel, one person.
let m = remindersFor([due('a', 'Challenge', 'Mornings')]);
assert.equal(m.get('a'), 'Spin Challenge in Mornings before you post. What will you get? 🎲');

// Two wheels coming due together are one notification, not two buzzes for one trip.
m = remindersFor([due('a', 'Challenge', 'Mornings'), due('a', 'Recovery', 'Mornings')]);
assert.equal(m.size, 1);
assert.equal(m.get('a'), 'Spin Challenge and Recovery in Mornings before you post. What will you get? 🎲');

// Three read as a list.
m = remindersFor([due('a', 'One', 'G'), due('a', 'Two', 'G'), due('a', 'Three', 'G')]);
assert.equal(m.get('a'), 'Spin One, Two and Three in G before you post. What will you get? 🎲');

// Wheels in different groups do not claim to be in one of them.
m = remindersFor([due('a', 'Challenge', 'Mornings'), due('a', 'Sauna', 'Evenings')]);
assert.match(m.get('a')!, /in 2 groups/);

// Everyone gets their own.
m = remindersFor([due('a', 'Challenge', 'Mornings'), due('b', 'Challenge', 'Mornings')]);
assert.equal(m.size, 2);
assert.equal(m.get('a'), m.get('b'));
assert.equal(SPIN_TITLE, "🎡 It's spin day!");

// The same wheel arriving twice for one person does not get said twice.
m = remindersFor([due('a', 'Challenge', 'Mornings'), due('a', 'Challenge', 'Mornings')]);
assert.equal(m.get('a'), 'Spin Challenge in Mornings before you post. What will you get? 🎲');


// ---- which wording somebody gets
{
  const list = ['a', 'b', 'c', 'd'];
  const users = ['0b6f…', 'e2c1-77', 'ari', 'x', '9f2e3a4b-0000-4000-8000-000000000001'];
  for (const u of users) for (const kind of ['open', 'lastcall', 'lapsed']) {
    for (let day = 20000; day < 20060; day++) {
      assert.equal(pick(list, u, day, kind), pick(list, u, day, kind));            // twice the same day: the same
      assert.notEqual(pick(list, u, day, kind), pick(list, u, day + 1, kind));     // and never the same two days running
      assert.notEqual(pick(['x', 'y'], u, day, kind), pick(['x', 'y'], u, day + 1, kind));
    }
  }
  ok(true, 'the same person, kind and day always gets the same wording, and the next day a different one');
  const seen = new Set(Array.from({ length: 4 }, (_, i) => pick(list, 'ari', 20000 + i, 'open')));
  ok(seen.size === 4, 'four days in a row go through all four wordings');
  ok(pick(['only'], 'ari', 20001, 'open') === 'only', 'a list of one is always that one');
  const spread = new Set(users.map(u => pick(list, u, 20000, 'open')));
  ok(spread.size > 1, 'and different people do not all get the same one on the same day');
}

// ---- the day's one notification
{
  const n = (over: Partial<Notice> = {}): Notice =>
    ({ user_id: 'a', kind: 'open', hours: 5, group_name: 'Mornings', others: 0, mates: 3,
       line: '', done: 0, needs: 0, ...over }) as Notice;
  // Every wording one notice can come out as, over enough days to see them all.
  const every = (x: Notice) => [...new Set(Array.from({ length: 12 }, (_, d) => { const l = noticeFor(x, 20000 + d); return `${l.title} | ${l.body}`; }))];
  const first = (x: Notice) => { const l = noticeFor(x, 20000); return `${l.title} | ${l.body}`; };

  // The window opening: today's goal and who is waiting, in four wordings.
  const op = every(n({ kind: 'open', line: '40 pushups' }));
  ok(op.length === 4 && op.every(t => t.startsWith('☀️ New day, fresh streak | ')), 'the window one has four wordings under one title', op.join('\n'));
  ok(op.includes("☀️ New day, fresh streak | Today's goal: 40 pushups. Mornings is waiting on you 🔥"), '  the main one says the goal and the group');
  ok(op.some(t => t.endsWith('👀 Mornings is already warming up. Your move.')), '  and one is only about the crew');
  // Without a line it is the clock, as it was.
  const w = first(n({ kind: 'open', hours: 4 }));
  assert.equal(w, '☀️ New day, fresh streak | 4 hours to post today. Mornings is waiting on you 🔥');
  ok(/1 hour to post/.test(first(n({ kind: 'open', hours: 1 }))), '  and says one hour, not one hours');

  // The night one (around 9 PM): every line that is true for them tonight, one a night.
  const lc = (over: Partial<Notice>) => [...new Set(Array.from({ length: 40 }, (_, d) => {
    const l = noticeFor(n({ kind: 'lastcall', hours: 3, ...over }), 20000 + d); return `${l.title} | ${l.body}`; }))];
  const zero = lc({ streak: 0 });
  ok(zero.includes('Day one starts tonight 🌱 | Plant the flag. One post and you officially have a streak.'), 'streak 0: day one', zero.join('\n'));
  ok(!zero.some(t => /texted me/.test(t)), '  and no "your streak misses you" with no streak');
  const four = lc({ streak: 4, line: '20 pushups', others: 2, mates: 3 });
  ok(four.includes("Day 5 is knocking 🚪 | 4 days in. Don't leave it standing out in the hallway 😅"), 'streak 4: day 5 is knocking', four.join('\n'));
  ok(four.includes("Mornings is moving 👀 | 2 of 3 already posted. Don't be the plot twist 🎬"), '  the crew, with real numbers');
  ok(four.includes('So close 🤏 | Just 20 pushups left. Knock them out, then sleep like a champ 😴'), '  what is left');
  ok(four.includes("Still plenty of time ⏰ | 3 hours left. Not an emergency yet. Let's keep it that way 😎"), '  the hours');
  ok(four.includes('Your streak texted me 😬 | It says it misses you. Post something, quick 💬') && four.length === 5, '  and the funny one: five lines in all');
  ok(lc({ streak: 1 }).includes("Day 2 is knocking 🚪 | 1 day in. Don't leave it standing out in the hallway 😅"), '  one day, not one days');
  const week = lc({ streak: 12 });
  ok(week.includes("12 days. Don't you dare 😤 | 12 days of showing up. Tonight keeps the streak breathing 🔥")
    && !week.some(t => /knocking|legend/.test(t)), 'streak 12 names the streak', week.join('\n'));
  const legend = lc({ streak: 45 });
  ok(legend.includes("45 days and counting 👑 | You're basically a legend now. Legends post before bed.")
    && legend.some(t => /^45 days\. Don't you dare/.test(t)), 'streak 45: the legend line as well');
  const unknown = lc({ streak: undefined, line: '20 pushups' });
  ok(!unknown.some(t => /streak|Day \d|Day one|days in/i.test(t)) && unknown.length === 2, 'with no streak from the database, only the lines that do not need it', unknown.join('\n'));
  ok(lc({ streak: null }).every(t => !/streak|Day one/i.test(t)), '  and the same for a null one');
  const late = lc({ streak: undefined, hours: 2 });
  ok(late.length === 1 && !/undefined|null|NaN/.test(late[0]), 'nothing true to say still reads as a sentence', late[0]);
  const all = [...zero, ...four, ...week, ...legend, ...unknown, ...late];
  ok(!all.some(t => /undefined|null|NaN|breaks the streak|the one who|letting/i.test(t)), 'no blanks, and never the group you are letting down');
  ok(all.every(t => /\p{Extended_Pictographic}/u.test(t)), 'every one has an emoji');
  // Tonight's is not last night's.
  const nights = Array.from({ length: 10 }, (_, d) => noticeFor(n({ kind: 'lastcall', hours: 3, streak: 4, line: '20 pushups' }), 20000 + d).title);
  ok(nights.every((t, i) => i === 0 || t !== nights[i - 1]), 'a different one from the night before, every night');

  // The challenge one takes the evening instead of last call, never as well.
  const ch = first(n({ kind: 'challenge', group_name: 'Challenge', done: 1, needs: 3, hours: 3 }));
  assert.equal(ch, '🏁 Final stretch! | 1 of 3 days done. Challenge ends tonight 🔥 3 hours left.');
  const one = first(n({ kind: 'challenge', group_name: 'Pushup month', done: 2, needs: 3, hours: 3 }));
  assert.equal(one, '🏁 Final stretch! | 2 of 3 days done. One more post tonight and Pushup month is yours 🔥 3 hours left.');
  const none = first(n({ kind: 'challenge', group_name: 'Challenge', done: 0, needs: 2, hours: 3 }));
  ok(!/One more/.test(none) && /0 of 2/.test(none), '  but nothing done yet is not one more', none);
  ok(!/undefined/.test(first(n({ kind: 'challenge', group_name: '', needs: 0, hours: 1 }))), '  and with no name it is your challenge');
  assert.equal(NOTICE_META.challenge.tag, NOTICE_META.lastcall.tag);
  ok(true, 'a challenge wears last call\'s tag, because it stands in its place');

  // Three to six days: the real number, and nothing guilty.
  const lap = every(n({ kind: 'lapsed', others: 2, since_days: 4 }));
  ok(lap.length === 3 && lap.every(t => t.startsWith('👋 Mornings misses you | ')), 'the lapsed one has three wordings', lap.join('\n'));
  ok(lap.includes("👋 Mornings misses you | 4 days since your last post. One quick rep and you're back 💪"), '  one with the real count');
  ok(lap.includes('👋 Mornings misses you | 💬 Your crew posted today. Come see what you missed 👀'), '  one only when somebody did post');
  const quiet = every(n({ kind: 'lapsed', others: 0, since_days: 5 }));
  ok(quiet.length === 2 && !quiet.some(t => /posted today/.test(t)), 'and does not claim they posted when nobody did', quiet.join('\n'));
  ok(!lap.some(t => /hour/.test(t)), 'a lapsed message is not a countdown');
  for (const since of [undefined, null]) {
    const b = every(n({ kind: 'lapsed', others: 2, since_days: since }));
    ok(b.some(t => /It's been a few days\./.test(t)) && !b.some(t => /\d days/.test(t)), `  with no number (${since}) it does not invent one`);
  }
  assert.equal(first(n({ kind: 'lapsed', group_name: '', since_days: 3 })), "👋 Your crew misses you | 3 days since your last post. One quick rep and you're back 💪");
  // A week and more: a fresh start, no guilt.
  const ten = every(n({ kind: 'lapsed', others: 2, since_days: 10 }));
  ok(ten.length === 2 && ten.includes("🌱 Fresh start today? | It's been 10 days. No guilt, just one small post to get rolling. Mornings is cheering for you 🙌")
    && ten.includes('🌱 Fresh start today? | 🙌 Mornings would love to see you back. One post is all it takes.'), 'from a week on it is a fresh start', ten.join('\n'));
  ok(!ten.some(t => /falling behind|relying/i.test(t)), '  and never says falling behind or relying on you');
  ok(every(n({ kind: 'lapsed', group_name: '', since_days: 12 })).every(t => /Your crew/.test(t)), '  with no group to name, it is your crew');

  // The promise the whole block exists to keep: the lapsed message stands in for the
  // window one, so it carries the same tag and replaces it rather than stacking beside it.
  assert.equal(NOTICE_META.lapsed.tag, NOTICE_META.open.tag);
  ok(NOTICE_META.lastcall.tag !== NOTICE_META.open.tag, 'and last call is its own, because it is allowed to arrive as well');

  // A month's or a year's total, once, near the end (schema v60).
  assert.equal(first(n({ kind: 'period', line: '4 lb', group_name: 'Run club', unit: 'month', days_left: 3 })),
    '📅 3 days left this month | 4 lb to go in Run club. Finish the month strong 🏁');
  assert.equal(first(n({ kind: 'period', line: '2 books', group_name: 'Readers', unit: 'year', days_left: 1 })),
    '📅 Last day of the year | 2 books to go in Readers. Finish the year strong 🏁');
  ok(true, 'a total still short near its end says what is left and how many days');
  assert.equal(NOTICE_META.period.tag, NOTICE_META.open.tag);

  // The month's awards (schema v64). On the 1st: they are in, and not who won.
  assert.equal(first(n({ kind: 'awards', group_name: 'Mornings', award_month: '2026-10-01', award_groups: 1 })),
    "🏆 October awards are in! | Mornings' awards just dropped. Did you take one home? 👀");
  assert.equal(first(n({ kind: 'awards', group_name: 'Run club', award_month: '2026-01-01', award_groups: 3 })),
    '🏆 January awards are in! | Your awards just dropped, from Run club and 2 more groups. Did you take one home? 👀');
  ok(true, 'the awards say they are in, and how many groups, and not who won');
  // Three days before the month ends: who to beat, with what.
  assert.equal(first(n({ kind: 'beat', award_leaders: ['Sam'], award_amount: 120, award_metric: 'pushups' })),
    "🥇 Sam's on top | 3 days left to beat Sam's 120 pushups for Most in one video. Think you can? 😏");
  assert.equal(first(n({ kind: 'beat', award_leaders: ['Kim', 'Sam'], award_amount: 40, award_metric: 'miles' })),
    "🥇 Kim and Sam are on top | 3 days left to beat Kim and Sam's 40 miles for Most in one video. Think you can? 😏");
  assert.equal(first(n({ kind: 'beat', award_leaders: null, award_amount: null })),
    '🥇 Most in one video | 3 days left to take Most in one video. Think you can? 😏');
  ok(true, 'three days out, the one to beat, and a tie names both');
  assert.equal(NOTICE_META.awards.tag, NOTICE_META.open.tag);
  assert.equal(NOTICE_META.beat.tag, NOTICE_META.open.tag);

  for (const kind of ['open', 'lastcall', 'lapsed', 'challenge', 'period', 'awards', 'beat'] as const) {
    for (const t of every(n({ kind, group_name: '' }))) {
      ok(t.length > 0 && !/undefined|null|  /.test(t), `${kind} still reads as a sentence with no group to name`, t);
    }
  }
}

// ---- the end of somebody's day
{
  const one = endOfDayFor('40 pushups');
  assert.equal(one, '40 pushups to go. Still time tonight 💪');
  ok(endOfDayFor('40 pushups, 20 situps').includes('20 situps'), 'says what is left, both quotas');
  ok(!/streak/i.test(one), 'and says nothing about a streak');
  ok(!/undefined/.test(endOfDayFor('')), 'a line that came back empty still reads as a sentence');
}

console.log('all wheelday message checks passed');
