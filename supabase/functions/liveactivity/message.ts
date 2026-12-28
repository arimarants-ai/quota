// What the lock screen card is pushed: nothing but numbers and words, so it can be checked
// without Apple, a database or a clock (message.test.ts).

// The stage of the end of a day, from the minutes left to midnight: the same numbers as
// quota_stage in schema.sql and quotaStage in the app.
export const stageAt = (now: number, deadline: number): number => {
  const m = (deadline - now) / 60000;
  return m <= 0 || m > 240 ? 0 : m > 105 ? 1 : m > 60 ? 2 : m > 30 ? 3 : m > 5 ? 4 : 5;
};

// One row of live_activity_due(): a card to push to, and what to push.
export type CardRow = {
  // 'missed' (schema v71): the card's midnight passed with the goal not done. It is sent as
  // an end that takes the card off the lock screen at once.
  activity_id: string; token: string; event: 'update' | 'end' | 'missed'; stage: number;
  state: Record<string, unknown> | null; deadline: string;
};

// The words on the banner a stage push lights the screen with, from stage 3, with Apple's
// standard sound, so the card drops down and is heard. The midnight end carries no alert,
// so nothing makes a noise at midnight. Set ALERTS to false to have the card change
// without lighting the screen.
export const ALERTS = true;
export const alertFor = (stage: number, s: { streak: number; unit: string; left: string }) => {
  const lines = alertText(stage, s);
  return lines ? { ...lines, sound: 'default' } : null;
};
const alertText = (stage: number, s: { streak: number; unit: string; left: string }) => {
  const streak = s.streak > 0 ? `your ${s.streak} ${s.unit} streak` : '';
  switch (stage) {
    case 3: return { title: '⏳ 1 hour left', body: streak
      ? `Keep ${streak} alive.${s.left ? ` ${s.left} to go 🔥` : ' 🔥'}`
      : `Keep today alive.${s.left ? ` ${s.left} to go 🔥` : ''}` };
    case 4: return { title: '🚨 30 minutes!', body: s.left ? `${s.left} to go. Hit record, you've got this 🎥` : "Hit record, you've got this 🎥" };
    case 5: return { title: '🔥 5 minutes. Last push!', body: streak ? `Post now and ${streak} lives on.` : 'Post now and today counts.' };
    default: return null;
  }
};

// The row's state came from the app, so it is read as untrusted: only the four fields the
// card has, each its own type, the words cut short. Apple refuses a payload over 4 KB.
const clean = (state: CardRow['state']) => {
  const s = state ?? {};
  const words = (v: unknown) => (typeof v === 'string' ? v : '').slice(0, 120);
  const n = Number(s.streak);
  return {
    streak: Number.isFinite(n) ? Math.max(0, Math.min(100000, Math.floor(n))) : 0,
    unit: ['day', 'week', 'month', 'year'].includes(s.unit as string) ? (s.unit as string) : 'day',
    left: words(s.left),
    crew: words(s.crew),
  };
};

/** The ActivityKit push for one card. Keys match QuotaActivityAttributes.ContentState. */
export function cardPayload(row: CardRow, now = Date.now()): string {
  const s = clean(row.state);
  const missed = row.event === 'missed';
  const end = row.event === 'end' || missed;
  const deadline = Math.floor(new Date(row.deadline).getTime() / 1000);
  const stage = Math.max(0, Math.min(5, Math.floor(row.stage)));
  const alert = !end && ALERTS ? alertFor(stage, s) : null;
  return JSON.stringify({
    aps: {
      timestamp: Math.floor(now / 1000),
      event: end ? 'end' : 'update',
      'content-state': { ...s, done: end && !missed, stage: end ? 0 : stage },
      'stale-date': deadline,
      // Done: the card says so for ten minutes, as it does when the app ends it, then goes.
      // Missed: the day is over and there is nothing to say, so it goes at once.
      ...(end ? { 'dismissal-date': Math.floor(now / 1000) + (missed ? 0 : 600) } : {}),
      ...(alert ? { alert } : {}),
    },
  });
}

// ---- a card started from here (schema v77), on iOS 17.2 and later

// One row of countdown_starts_due(): a phone to start a card on, and what it says.
export type StartRow = { phone: string; token: string; state: Record<string, unknown> | null; deadline: string; day: string };

/** The ActivityKit push that starts a card. `attributes` matches QuotaActivityAttributes. */
export function startPayload(row: StartRow, now = Date.now()): string {
  const s = clean(row.state);
  const deadline = Math.floor(new Date(row.deadline).getTime() / 1000);
  return JSON.stringify({
    aps: {
      timestamp: Math.floor(now / 1000),
      event: 'start',
      'attributes-type': 'QuotaActivityAttributes',
      attributes: { deadline },
      'content-state': { ...s, done: false, stage: Math.max(2, stageAt(now, deadline * 1000)) },
      'stale-date': deadline,
      // Apple will not start a card without an alert. No sound: the card the app starts has none.
      alert: { title: "Today isn't done yet", body: s.left ? `${s.left} to go before midnight.` : 'Finish before midnight.' },
    },
  });
}

/** Whether a start Apple refused is worth asking for again: only when it plainly did not go out. */
export const startAgain = (status: number) => status === 429 || status >= 500;
