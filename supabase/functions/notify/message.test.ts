// Run: node --experimental-strip-types message.test.ts
import { chatFor, forfeitFor, forfeitPaidFor, flagFor, messageFor, socialFor, totalFrom, verdictFor } from './message.ts';
let n = 0;
const eq = (got: string, want: string, msg: string) => {
  if (got !== want) throw new Error(`FAIL ${msg}\n  got:  ${got}\n  want: ${want}`);
  console.log('  ok  ' + msg); n++;
};
// Some of these are about what a sentence must and must not carry rather than its exact
// wording, which is a thing worth being able to change without editing a test.
const ok = (cond: boolean, msg: string, saw = '') => {
  if (!cond) throw new Error(`FAIL ${msg}${saw ? `\n  saw: ${saw}` : ''}`);
  console.log('  ok  ' + msg); n++;
};

// What a post says, as one string: the title and the body, so both are checked at once.
const said = (l: { title: string; body: string }) => `${l.title} | ${l.body}`;
const posted = (name: string, what: string, where = '') => `💪 ${name} just posted | ${what}${where ? ` in ${where}` : ''}. Go watch it, then post yours 👀`;
const finished = (name: string, goal = "today's goal", where = '') => `✅ ${name} hit the goal | ${name} finished ${goal}${where ? ` in ${where}` : ''} 🎉 You next?`;

const push100 = [{ metric: 'pushups', target: 100 }];
const both = [{ metric: 'pushups', target: 100 }, { metric: 'situps', target: 50 }];

eq(said(messageFor('John', 'pushups', 30, push100, [{ metric: 'pushups', amount: 30 }])),
   posted('John', '30 pushups'), 'partial progress reports the amount, and says it was posted');

eq(said(messageFor('Sydney', 'pushups', 40, push100,
   [{ metric: 'pushups', amount: 60 }, { metric: 'pushups', amount: 40 }])),
   finished('Sydney', "today's goal"), 'the post that reaches the target announces the goal');

eq(said(messageFor('Sydney', 'pushups', 10, push100,
   [{ metric: 'pushups', amount: 100 }, { metric: 'pushups', amount: 10 }])),
   posted('Sydney', '10 pushups'), 'a post after the goal is already met does not re-announce');

// A post of 0 (schema v61) is a post: it says 0, it adds nothing, and it never finishes a
// goal or announces one twice.
eq(said(messageFor('Mo', 'miles', 0, [{ metric: 'miles', target: 3 }], [{ metric: 'miles', amount: 0 }], null, 'Runners')),
   posted('Mo', '0 miles', 'Runners'), 'a post of 0 says 0, not nothing');
eq(said(messageFor('Mo', 'miles', 0, [{ metric: 'miles', target: 3 }], [{ metric: 'miles', amount: 3 }, { metric: 'miles', amount: 0 }])),
   posted('Mo', '0 miles'), 'a 0 after the goal is met does not announce it again');
eq(said(messageFor('Mo', 'lb', 0, [{ metric: 'lb', target: 10 }], [{ metric: 'lb', amount: 9 }, { metric: 'lb', amount: 0 }], null, null, 'monthly')),
   posted('Mo', '0 lb'), 'a 0 adds nothing to a month\'s total, so 9 of 10 is still short');
eq(said(messageFor('Mo', 'lb', 1, [{ metric: 'lb', target: 10 }], [{ metric: 'lb', amount: 9 }, { metric: 'lb', amount: 0 }, { metric: 'lb', amount: 1 }], null, null, 'monthly')),
   finished('Mo', "this month's goal"), 'and the post that reaches it after a 0 still announces it');

eq(said(messageFor('Ari', 'pushups', 100, both, [{ metric: 'pushups', amount: 100 }])),
   posted('Ari', '100 pushups'), 'one of two quotas met is not the goal');

eq(said(messageFor('Ari', 'situps', 50, both,
   [{ metric: 'pushups', amount: 100 }, { metric: 'situps', amount: 50 }])),
   finished('Ari', "today's goal"), 'the last outstanding quota completes the goal');

eq(said(messageFor('Ari', 'pushups', 200, push100, [{ metric: 'pushups', amount: 200 }])),
   finished('Ari', "today's goal"), 'overshooting in one post still completes it');

eq(said(messageFor('Ari', 'pushups', 5, [], [{ metric: 'pushups', amount: 5 }])),
   posted('Ari', '5 pushups'), 'a group with no quotas never announces a goal');

// A post done with the wheel's challenge says what was actually done, rather than the
// group's plain metric.
eq(said(messageFor('Bob', 'pushups', 25, [{ metric: 'pushups', target: 100 }], [{ metric: 'pushups', amount: 25 }], 'decline')),
   posted('Bob', '25 decline pushups'), 'a challenge shows up in the notification');

eq(said(messageFor('Bob', 'pushups', 25, [{ metric: 'pushups', target: 100 }], [{ metric: 'pushups', amount: 25 }])),
   posted('Bob', '25 pushups'), 'without one, nothing changes');

eq(said(messageFor('Bob', 'pushups', 25, [{ metric: 'pushups', target: 100 }], [{ metric: 'pushups', amount: 25 }], null)),
   posted('Bob', '25 pushups'), 'and a null challenge is the same as none');

eq(said(messageFor('Bob', 'pushups', 100, [{ metric: 'pushups', target: 100 }], [{ metric: 'pushups', amount: 100 }], 'decline')),
   finished('Bob', "today's goal"), 'finishing the day still announces the goal');

// A month's or a year's goal is a total (schema v60): the posts that add up are the
// stretch's, and the one that crosses the line finishes the month, not the day.
const lb = [{ metric: 'lb', target: 10 }];
eq(said(messageFor('Kim', 'lb', 3, lb, [{ metric: 'lb', amount: 2 }, { metric: 'lb', amount: 5 }, { metric: 'lb', amount: 3 }], null, 'Run club', 'monthly')),
   finished('Kim', "this month's goal", 'Run club'), "2 + 5 + 3 lb across the month finishes the month's goal");
eq(said(messageFor('Kim', 'lb', 2, lb, [{ metric: 'lb', amount: 2 }, { metric: 'lb', amount: 5 }], null, 'Run club', 'monthly')),
   posted('Kim', '2 lb', 'Run club'), '  short of the total, it is just a post');
eq(said(messageFor('Kim', 'books', 1, [{ metric: 'books', target: 3 }], [{ metric: 'books', amount: 2 }, { metric: 'books', amount: 1 }], null, null, 'yearly')),
   finished('Kim', "this year's goal"), "  and a year's says so");
eq(said(messageFor('Kim', 'pushups', 50, [{ metric: 'pushups', target: 50 }], [{ metric: 'pushups', amount: 50 }], null, null, 'weekly')),
   finished('Kim', "today's goal"), "a week's quota is still a day's, done on some days");
eq(totalFrom('monthly', '2026-11-28') + ' ' + totalFrom('yearly', '2026-11-28') + ' ' + totalFrom('weekly', '2026-11-28') + ' ' + totalFrom(undefined, '2026-11-28'),
   '2026-11-01 2026-01-01 2026-11-28 2026-11-28', 'what adds up starts on the 1st of the month or year, and is the day for anything else');

// The post's id rotates the wording; each one still says who, and never anything but the post.
{
  const all = [0, 1, 2, 3].map(seed => messageFor('Bob', 'pushups', 25, push100, [{ metric: 'pushups', amount: 25 }], 'decline', 'Mornings', null, seed));
  ok(new Set(all.slice(0, 3).map(l => l.body)).size === 3, 'three wordings for a post, picked by the post id', all.map(l => l.body).join(' / '));
  ok(all[3].body === all[0].body, '  and they come round again');
  ok(all.every(l => l.title === '💪 Bob just posted'), '  under one title that says who');
  ok(all.every(l => /25 decline pushups|New proof from Bob/.test(l.body)), '  and what they did, as before', all.map(l => l.body).join(' / '));
  eq(all[1].body, "🔥 Bob's in with 25 decline pushups. Your turn?", '  the second one');
  eq(all[2].body, '📹 New proof from Bob in Mornings.', '  the third one');
}

// Nobody who is done, or resting, is told it is their turn: same news, no nudge.
for (const seed of [0, 1, 2]) {
  const l = said(messageFor('Sam', 'pushups', 20, push100, [{ metric: 'pushups', amount: 20 }], null, 'Mornings', null, seed, false));
  ok(!/yours|your turn|you next/i.test(l) && /just posted/.test(l) && /Sam|20 pushups/.test(l), `a post, wording ${seed}, without the nudge`, l);
}
eq(said(messageFor('Sam', 'pushups', 100, push100, [{ metric: 'pushups', amount: 100 }], null, 'Mornings', null, 0, false)),
   "✅ Sam hit the goal | Sam finished today's goal in Mornings 🎉", 'and a goal hit, without "You next?"');

// Decimals (schema v75): the goal is `exact` when there is one, and adding up has no noise.
{
  const q = [{ metric: 'miles', target: 1, exact: 0.3 }];
  ok(/hit the goal/.test(messageFor('Sam', 'miles', 0.2, q, [{ metric: 'miles', amount: 0.1 }, { metric: 'miles', amount: 0.2 }]).title), '0.1 and 0.2 finish a goal of 0.3');
  ok(/0\.1 miles/.test(messageFor('Sam', 'miles', 0.1, q, [{ metric: 'miles', amount: 0.1 }]).body), 'and an amount is said with its decimals');
}

console.log(`\nall ${n} message checks passed`);

// --- everything that is not a post
eq(said(socialFor('friend', 'Ari')), '👋 New friend request | Ari wants to keep you accountable. Accept?', 'a friend request says who');
eq(said(socialFor('accepted_friend', 'Sam')), '🤝 You and Sam are friends | Sam accepted your request. Say hi!', 'an accepted one says who');
eq(said(socialFor('group', 'Ari', 'Lock In')), "🎉 You're in! | Ari added you to Lock In. See what the crew's up to 👀", 'a group invite names the group');
eq(said(socialFor('joined_group', 'Sam', 'Mornings')), '🙌 Welcome, Sam! | Sam just joined Mornings.', 'joining a group says which one');
eq(said(socialFor('like', 'Ari')), '❤️ Ari liked your proof | Nice work, keep it rolling 💪', 'a like says whose');
// Who, and what they did, and never the words: those are read in the app.
eq(said(socialFor('comment', 'Ari', 'nice one')), '💬 Ari commented | Ari commented on your proof. Tap to see what they said 👀', 'a comment says who, not what');
eq(said(socialFor('reply', 'Ari', 'nice one')), '↩️ Ari replied | Ari replied to your comment. Keep the convo going!', 'a reply says it is a reply to yours');
eq(said(socialFor('comment_like', 'Ari', 'nice one')), "👍 Ari liked your comment | Looks like you're funny 😄", 'a comment like does not quote the comment');
eq(said(socialFor('reaction', 'Ari', '🔥')), '🔥 Ari reacted | Ari reacted 🔥 to your proof', 'a reaction carries the emoji and says what it was on');
eq(said(socialFor('reaction', 'Ari')), 'Ari reacted | Ari reacted to your proof', '  and reads properly without one');
// A story says it is a story: it will not be there tomorrow, and the post it is not still is.
eq(said(socialFor('story_like', 'Ari')), '❤️ Ari liked your story | Stories vanish in a day. Go see who else watched.', 'a story like says so');
eq(said(socialFor('story_reaction', 'Ari', '🔥')), '🔥 Ari reacted | Ari reacted 🔥 to your story', '  and a story reaction carries the emoji');
eq(said(socialFor('story_reaction', 'Ari')), 'Ari reacted | Ari reacted to your story', '  reading properly without one');
eq(said(socialFor('message_reaction', 'Ari', '😂')), '😂 Ari reacted | Ari reacted 😂 to your message', 'a reaction to a message');

// A chat notification names the chat and the person, never the words.
eq(said(chatFor('Ari', 'Lock In')), '💬 Ari messaged Lock In | Tap to read it', 'a group message names the group');
eq(said(chatFor('Ari')), '💬 Message from Ari | Tap to see what they said', 'a private one says so');
eq(said(chatFor('Ari', 'Lock In', true)), '↩️ Ari replied to you | Jump back into Lock In', 'a reply in a group says it answers you');
eq(said(chatFor('Ari', null, true)), '↩️ Ari replied to you | Ari replied to your message', 'and in a private chat');

// A forfeit says who and what, in the crew's own words; paid says who marked it. No money.
eq(said(forfeitFor('Sam', 'buys coffee')), '😬 Sam owes the crew | Forfeit: buys coffee. Time to collect', 'a forfeit names who owes and what');
eq(said(forfeitPaidFor('Ari')), "✅ You're square | Ari marked your forfeit paid. Debt cleared 🙌", 'paid says who marked it');
ok(![said(forfeitFor('Sam', 'buys coffee')), said(forfeitPaidFor('Ari'))].some(t => /[$£€]|\d/.test(t)), '  and neither carries an amount');

// ---- questioning somebody's proof
// The same two events, four different sentences, because being asked to vote and being
// told about your own are not the same thing to read on a lock screen.
{
  const asked = said(flagFor('Max', '20 pushups', false));
  const told = said(flagFor('Max', '20 pushups', true));
  eq(asked, '🗳️ Your vote counts | Max questioned 20 pushups. Have your say.', 'somebody else is asked to vote');
  eq(told, '🚩 Max questioned your post | The group is voting on it now. Tap to see.', 'the person it is about is told, not asked');

  eq(said(verdictFor('20 pushups', true, true)), "🔁 Redo needed | The group says your 20 pushups needs a redo. There's still time today, you've got this 💪", 'an upheld flag says what to do about it');
  eq(said(verdictFor('20 pushups', false, true)), '✅ Your post stands | The group let your 20 pushups stand. Nice work 🙌', 'a dismissed one says it stands');
  const lostThem = said(verdictFor('20 pushups', true, false));
  ok(!/your/i.test(lostThem) && /redo/.test(lostThem), 'and the group hears about it without being blamed for it', lostThem);
  ok(!/your/i.test(said(verdictFor('20 pushups', false, false))), '  either way');
  eq(said(verdictFor('60 pushups', true, true, '20 of 60 pushups')), "🔁 20 of 60 pushups removed | The group took 20 of 60 pushups off. There's still time today to make it up 💪", 'a partial one says how much came off');
  eq(said(verdictFor('60 pushups', true, false, '20 of 60 pushups')), '🗳️ The votes are in | The group removed 20 of 60 pushups.', '  and the group hears how much too');
  eq(said(verdictFor('60 pushups', false, true, '20 of 60 pushups')), '✅ Your post stands | The group let your 60 pushups stand. Nice work 🙌', '  a dismissed one stands whatever it asked for');
}

// ---- reports
{
  const { reportFor, reportDecidedFor, reasonLabel, thingWord } = await import('./message.ts');
  eq(reasonLabel('self_harm'), 'self-harm', 'self_harm reads as self-harm');
  eq(reasonLabel('fake'), 'fake proof', 'fake reads as fake proof');
  eq(reasonLabel('sexual'), 'sexual content', 'sexual reads as sexual content');
  eq(reasonLabel('spam'), 'spam', 'spam stays spam');
  eq(thingWord('post', '1/u/2.mp4'), 'video', 'a post with a clip is a video');
  eq(thingWord('post', '1/u/2.jpg'), 'photo', 'a post with a picture is a photo');
  eq(thingWord('comment'), 'comment', 'a comment is a comment');
  eq(reportFor('Sam', 'video', 'Mornings', 'self_harm'),
     "Sam's video in Mornings was reported for self-harm. Tap to review.", 'the report push says who, what, where and why');
  eq(reportFor('Sam', 'message', null, 'fake'),
     "Sam's message was reported for fake proof. Tap to review.", 'a private message has no group to name');
  eq(said(reportDecidedFor(true)), '🙏 Thanks for reporting | We took it down.', 'the reporter hears it came down');
  eq(said(reportDecidedFor(false)), "🙏 Thanks for reporting | We looked into it and it's staying up.", 'the reporter hears it stayed up');
}
