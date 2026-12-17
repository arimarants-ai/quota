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
