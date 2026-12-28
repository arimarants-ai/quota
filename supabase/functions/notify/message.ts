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
