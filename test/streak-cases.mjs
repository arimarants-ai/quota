// The day streak, worked out twice: overallRun in index.html and day_streak in schema.sql.
// The cases are in streak-cases.json and both have to give the same answer. boot.test.mjs
// runs them in the page; this file turns them into SQL for schema.test.sh.
//
// A case: `today`, `groups` (schedule, active_days, per_week, target, joined, wheel) and
// `posts` ([group, day, amount]). The amount is the target when it is left out.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const cases = JSON.parse(readFileSync(new URL('./streak-cases.json', import.meta.url), 'utf8'));

const lit = v => v == null ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
// Everything one case needs, under ids of its own, for one person living in UTC.
export function caseSql(c, i, base = 730000) {
  const uid = `73000000-0000-0000-0000-${String(i).padStart(12, '0')}`, out = [];
  const gid = k => base + i * 10 + k;
  out.push(`insert into auth.users (id) values ('${uid}');`,
    `insert into public.profiles (id, username, tz) values ('${uid}', 'v73_${i}', 'UTC');`);
  c.groups.forEach((g, k) => {
    out.push(`insert into public.groups (id, name, quotas, schedule, active_days, per_week, created_at) overriding system value values (${gid(k)}, 'g', '[{"metric":"reps","target":${g.target || 10}}]', ${lit(g.schedule || 'daily')}, ${g.active_days ? `'{${g.active_days}}'` : `'{0,1,2,3,4,5,6}'`}, ${lit(g.per_week)}, '2026-01-01T12:00Z');`,
      `insert into public.group_members (group_id, user_id, joined_at) values (${gid(k)}, '${uid}', '${g.joined || '2026-01-01'}T12:00Z');`);
    if (g.wheel) {
      out.push(`insert into public.wheels (id, group_id, name, every_days, starts_on, breaks_streak) overriding system value values (${gid(k)}, ${gid(k)}, 'w', ${g.wheel.every_days}, '${g.wheel.starts_on}', true);`);
      (g.wheel.spins || []).forEach((sp, j) => out.push(`insert into public.spins (id, wheel_id, user_id, cycle, results, sat_out) overriding system value values (${gid(k) * 100 + j}, ${gid(k)}, '${uid}', ${sp.cycle}, '[{"kind":"challenge","value":"one leg"}]', ${!!sp.sat_out});`));
    }
  });
  c.posts.forEach(([k, day, n, spin]) => out.push(`insert into public.posts (group_id, user_id, metric, amount, video_path, day, spin_id, challenge) values (${gid(k)}, '${uid}', 'reps', ${n ?? (c.groups[k].target || 10)}, 'x.mp4', '${day}', ${spin == null ? 'null' : gid(k) * 100 + spin}, ${spin == null ? 'null' : "'one leg'"});`));
  out.push(`do $$ begin if public.day_streak('${uid}', '${c.today}') is distinct from ${c.want} then raise exception 'day_streak: % should be ${c.want}, got %', ${lit(c.name)}, public.day_streak('${uid}', '${c.today}'); end if; end $$;`);
  return out.join('\n');
}

// The same case as the page holds it, for overallRun.
export const casePage = c => ({ name: c.name, today: c.today, want: c.want,
  groups: c.groups.map((g, k) => ({ id: 7300 + k, quotas: [{ metric: 'reps', target: g.target || 10 }], members: ['z'], schedule: g.schedule || 'daily',
    active_days: g.active_days || [0, 1, 2, 3, 4, 5, 6], per_week: g.per_week ?? null, created_at: '2026-01-01T12:00' })),
  joined: Object.fromEntries(c.groups.map((g, k) => [`${7300 + k}|z`, `${g.joined || '2026-01-01'}T12:00`])),
  wheels: c.groups.flatMap((g, k) => g.wheel ? [{ id: 7300 + k, group_id: 7300 + k, active: true, breaks_streak: true, every_days: g.wheel.every_days, starts_on: g.wheel.starts_on, stages: [] }] : []),
  spins: c.groups.flatMap((g, k) => ((g.wheel || {}).spins || []).map((sp, j) => ({ id: (7300 + k) * 100 + j, wheel_id: 7300 + k, user_id: 'z', cycle: sp.cycle, sat_out: !!sp.sat_out, results: [{ kind: 'challenge', value: 'one leg' }] }))),
  totals: c.posts.map(([k, d, n, spin]) => ({ g: 7300 + k, u: 'z', d, m: 'reps', n: n ?? (c.groups[k].target || 10), sp: spin == null ? null : (7300 + k) * 100 + spin, ch: spin == null ? null : 'one leg' })) });

// Runs in the page: overallRun over the cases, putting back whatever was there.
export const runInPage = list => {
  // The clock stands at the case's own today, which is what decides whether a wheel's cycle is over.
  const was = [S.totals, S.joined, S.wheels, S.spins], Real = Date;
  const out = list.map(c => {
    self.Date = class extends Real {
      constructor(...a) { a.length ? super(...a) : super(`${c.today}T12:00`); }
      static now() { return Real.parse(`${c.today}T12:00`); }
    };
    S.totals = c.totals; S.wheels = c.wheels; S.spins = c.spins;
    S.joined = Object.fromEntries(Object.entries(c.joined).map(([k, v]) => [k, Date.parse(v)]));
    return overallRun('z', c.groups, c.today).n;
  });
  [S.totals, S.joined, S.wheels, S.spins] = was; self.Date = Real;
  return out;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // One transaction, rolled back, so the rest of the schema test never sees these people.
  // The spin a post would need first is not what is being tested, so its trigger stands aside.
  console.log(['reset role;', 'begin;', 'set local session_replication_role = replica;', ...cases.map((c, i) => caseSql(c, i + 1)), 'rollback;',
    `\\echo PASS: the day streak, the same ${cases.length} cases as the app`].join('\n'));
}
