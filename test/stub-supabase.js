// A stand-in for supabase-js, served in its place by boot.test.mjs so the load path can
// be put into states that are hard to reach on purpose: an expired token, a refresh that
// fails, a session read that never returns. Driven by self.__MODE, set before the page runs.
(function () {
  const M = () => (self.__MODE || {});
  self.__calls = { loads: 0 };
  const err = m => { const e = new Error(m); e.status = /jwt|expired/i.test(m) ? 401 : 500; return e; };
  // Enough of a feed to render a post: one group the user is in, and one post in it.
  const POST = { id: 1, group_id: 1, user_id: 'u1', metric: 'pushups', amount: 50, caption: 'fifty in the bag', video_path: 'p.mp4', day: new Date().toLocaleDateString('en-CA'), created_at: new Date().toISOString() };
  // Proof is a clip or a picture, and the feed has to tell them apart off the file alone.
  const SHOT = { ...POST, id: 2, caption: 'and a picture', video_path: 'p.jpg' };
  // Sam hit the quota on 3 of the last 4 days; Ari only today. Enough to order a board.
  const ago = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA');
  // Long enough to have clips well off the screen, for the cases about what a feed does
  // with the ones nobody is looking at.
  const EXTRA = Array.from({length: M().manyPosts || 0}, (_, i) => ({
    id: 200 + i, group_id: 1, user_id: 'u2', metric: 'pushups', amount: 50, caption: '',
    video_path: `e${i}.mp4`, day: new Date(Date.now() - (i + 5) * 864e5).toLocaleDateString('en-CA'),
    created_at: new Date(Date.now() - (i + 5) * 864e5).toISOString(),
  }));
  // Sam has posted today and Ari has not: the one state the day's lock exists for. Ari's
  // own post is dropped in the same breath, because the lock is about having nothing in.
  const SAM_TODAY = M().samToday ? [{
    id: 300, group_id: 1, user_id: 'u2', metric: 'pushups', amount: 50, caption: 'up before you',
    video_path: 'sam-today.mp4', day: new Date().toLocaleDateString('en-CA'), created_at: new Date().toISOString(),
  }] : [];
  const HISTORY = [1, 2, 3].map((n, i) => ({
    id: 100 + i, group_id: 1, user_id: 'u2', metric: 'pushups', amount: 50, caption: '',
    video_path: `s${i}.mp4`, day: ago(n), created_at: new Date(Date.now() - n * 864e5).toISOString(),
  }));
  // A chain of two wheels, anchored 10 days back on a 5-day cycle, so the group is on
  // cycle 2 and nobody has spun it yet.
  const WHEEL = { id: 7, group_id: M().wheelGroup || 1, name: 'Challenge', every_days: 5, remind_hour: 8,
    breaks_streak: false, active: true, starts_on: ago(10),
    created_by: M().theirWheel ? 'u2' : 'u1' };
  const BORROW_TEXT = "Someone else's challenge";
  const STAGES = [
    { id: 1, wheel_id: 7, seq: 0, kind: 'challenge', label: 'Your challenge',
      segments: M().borrowWheel ? [BORROW_TEXT, BORROW_TEXT] : ['100 burpees', '5k run', 'plank 3 min', 'cold shower'] },
    { id: 2, wheel_id: 7, seq: 1, kind: 'days', label: 'On how many days', segments: ['1', '2', '3'] },
  ].filter(st => !(M().noDayWheel && st.kind === 'days'));
  // Sam's own spin for the current cycle, when a test needs somebody else's challenge to
  // exist. Off by default: most cases want "Sam: not spun yet".
  const cycleNow = Math.floor((Math.round(Date.now() / 864e5) - Math.round(Date.parse(WHEEL.starts_on) / 864e5)) / WHEEL.every_days);
  self.__spins = M().samSpun ? [{
    id: 90, wheel_id: 7, user_id: 'u2', cycle: cycleNow, sat_out: false, days_required: 2,
    results: [{ seq: 0, kind: 'challenge', label: 'Your challenge', value: '5k run', i: 1, segs: STAGES[0].segments }],
  }] : [];
  self.__muted = self.__muted || {};
  const GOOD_CODE = 'abc123XYZ789';
  const SAM_CODE = 'samSAM123456', MY_CODE = 'mine12345678';
  self.__friended = null;
  self.__joined = false;
  self.__ticks = []; self.__posts = []; self.__likes = []; self.__cmts = []; self.__reacts = [];
  self.__slikes = []; self.__sreacts = []; self.__edits = []; self.__badges = []; self.__clikes = []; self.__onprofile = {};
  // Stories were only ever pushed into S by hand from a test, which was enough while
  // nothing about one had to survive a round trip. Sharing proof onto a story does: what
  // the card points at is written into the row and read back out of it.
  self.__stories = [];
  // Questioning a post. The database seeds the flagger's own vote and works out when it
  // closes; both are done here too, or the page would be driven against a shape the real
  // thing never produces.
  self.__flags = []; self.__fvotes = [];
  // Talking to each other. Every group has a chat whether anything is in it or not, so
  // these start empty and a test puts what it needs in.
  self.__msgs = []; self.__mreacts = []; self.__reads = [];
  // A group's picture, read back through whatever the page last saved, the same way a
  // post's on_profile is: a test that sets it on S would lose it to the next load.
  self.__gpic = {};
  // Forfeits: what a group set, and what was noted or paid.
  self.__gforfeit = {}; self.__settle = [];
  // How often a group is, read back the same way once the page has saved one.
  self.__gsched = {};
  // Reporting and blocking. A report is written and never read back, the way the real
  // table has no select policy; blocks are read back, since they decide what is shown.
  self.__reports = []; self.__blocks = (M().blocks || []).map(user_id => ({ by_user: 'u1', user_id }));
  self.__deletedPosts = []; self.__rpcs = [];
  // The Reports screen (v56): two open cards and one decided, as mod_reports draws them.
  const hrs = n => new Date(Date.now() - n * 36e5).toISOString();
  self.__modOpen = [
    { id: 41, what: 'post', thing_id: 100, reason: 'harassment', details: 'keeps doing this', body: '', n: 2, reported_at: hrs(3),
      reporters: [{ id: 41, reason: 'harassment', details: 'keeps doing this', at: hrs(3), name: 'Kim', username: 'kim' },
                  { id: 42, reason: 'harassment', details: '', at: hrs(2), name: 'Lee', username: 'lee' }],
      poster_id: 'u2', poster_name: 'Sam', poster_username: 'sam', poster_avatar: null, group_id: 1, group_name: 'Mornings',
      posted_at: hrs(5), caption: 'big set today', metric: 'pushups', amount: 50, path: 's0.mp4', store: null,
      hidden: true, removed: false, gone: false, strikes: 1, suspended: false, resolution: null },
    { id: 43, what: 'comment', thing_id: 9, reason: 'self_harm', details: '', body: 'i cant do this anymore', n: 1, reported_at: hrs(1),
      reporters: [{ id: 43, reason: 'self_harm', details: '', at: hrs(1), name: 'Kim', username: 'kim' }],
      poster_id: 'u3', poster_name: 'Jo', poster_username: 'jo', group_id: 1, group_name: 'Mornings', posted_at: hrs(2),
      caption: 'i cant do this anymore', path: null, hidden: true, strikes: 0, suspended: false, resolution: null },
  ];
  // A comment that went with the post it was under (v58): only the report's saved copy is left.
  if (M().goneCard) self.__modOpen.push({ id: 44, what: 'comment', thing_id: 12, reason: 'harassment', details: '', body: 'the saved words', n: 1,
    reported_at: hrs(1), reporters: [{ id: 44, reason: 'harassment', details: '', at: hrs(1), name: 'Kim', username: 'kim' }],
    poster_id: 'u3', poster_name: 'Jo', poster_username: 'jo', group_id: 1, group_name: 'Mornings', posted_at: hrs(2),
    caption: 'the saved words', path: null, hidden: false, removed: false, gone: true, strikes: 0, suspended: false, resolution: null });
  // A report whose reporter has since deleted their account (v59): no name on it at all.
  if (M().goneReporter) self.__modOpen.push({ id: 45, what: 'post', thing_id: 101, reason: 'spam', details: 'they posted the same clip twice', body: '', n: 1,
    reported_at: hrs(1), reporters: [{ id: 45, reason: 'spam', details: 'they posted the same clip twice', at: hrs(1), name: null, username: null }],
    poster_id: 'u2', poster_name: 'Sam', poster_username: 'sam', group_id: 1, group_name: 'Mornings', posted_at: hrs(30),
    caption: '', metric: 'pushups', amount: 50, path: 's1.mp4', store: null, hidden: true, removed: false, gone: false, strikes: 0, suspended: false, resolution: null });
  self.__modDone = [
    { id: 30, what: 'post', thing_id: 77, reason: 'spam', n: 1, reported_at: hrs(30), reporters: [{ id: 30, username: 'kim', reason: 'spam', at: hrs(30) }],
      poster_id: 'u5', poster_name: 'Pat', poster_username: 'pat', group_name: 'Mornings', path: 'x.mp4', strikes: 3, suspended: true,
      resolution: 'removed', resolved_at: hrs(20), decided_by_name: 'Justin', polished_reason: 'Your post advertised a product, which is not allowed on Quota.',
      strike_no: 3, did_suspend: true, email_sent_at: null, email_error: 'Resend 500' },
  ];
  self.__decisions = [];
  self.__signups = []; self.__logins = []; self.__sessions = []; self.__resends = []; self.__resets = []; self.__userEdits = []; self.__otps = [];

  // Two members so the leaderboard has something to rank, and a group old enough for the
  // completion rate to have days to look at.
  const rows = t => ({
    // tour_seen_at is only on the row once v55 is run, so it is only here when a case says
    // so; every other case is a project that has not run it yet.
    profiles: [{ id: 'u1', username: M().noUsername ? null : 'ari', display_name: M().noUsername ? null : 'Ari',
      ...('tourSeen' in M() ? { tour_seen_at: M().tourSeen } : {}), ...('birthday' in M() ? { birthday: M().birthday } : {}), ...(M().suspended ? { suspended_at: new Date().toISOString() } : {}) },
      { id: 'u2', username: 'sam', display_name: 'Sam' },
      { id: 'u3', username: 'samwise', display_name: 'Sam Gamgee' }, { id: 'u4', username: 'rosie', display_name: 'Rosie Cotton' }],
    // Made by whoever the case says, and carrying a forfeit when the case gives one — read
    // back through whatever the page last saved, the way a group's picture is.
    groups: [{ id: 1, name: 'Mornings', quotas: M().quotas || [{ metric: 'pushups', target: 50 }], created_at: new Date(Date.now() - 40 * 864e5).toISOString(),
        created_by: M().groupBy || 'u1', forfeit: M().forfeit || null, forfeit_since: M().forfeit ? new Date(Date.now() - (M().forfeitDays || 10) * 864e5).toISOString() : null,
        // How often (v60), only when a case says: every other case is a project from before it.
        ...(M().schedule ? { schedule: M().schedule, per_week: M().perWeek || null } : {}) }]
      // More groups of the signed-in person's, when a case needs them.
      .concat((M().extraGroups || []).map(g => ({ created_at: new Date(Date.now() - 20 * 864e5).toISOString(), created_by: 'u1', ...g })))
      .map(g => (g.id in self.__gpic ? { ...g, avatar_path: self.__gpic[g.id] } : g))
      .map(g => (g.id in self.__gforfeit ? { ...g, ...self.__gforfeit[g.id] } : g))
      .map(g => (g.id in self.__gsched ? { ...g, ...self.__gsched[g.id] } : g)),
    group_members: (M().noGroup && !self.__joined ? [] : [{ group_id: 1, user_id: 'u1' }])
      .concat([{ group_id: 1, user_id: 'u2' }])
      .concat((M().extraGroups || []).map(g => ({ group_id: g.id, user_id: 'u1' })))
      .map(m => ({ ...m, muted: m.user_id === 'u1' && !!self.__muted[m.group_id] })),
    // on_profile is the one thing about a post that can change after it is posted, so it
    // is read back through whatever the page last set rather than off the fixture.
    posts: [...(M().samToday ? [] : [M().noCaption ? { ...POST, caption: '' } : POST]), ...SAM_TODAY, ...(M().photos ? [SHOT] : []), ...HISTORY, ...EXTRA, ...self.__posts]
      .map(p => ({ on_profile: false, ...p, ...(p.id in self.__onprofile ? { on_profile: self.__onprofile[p.id] } : {}) }))
      // Proof already on R2 (schema v50), for the cases about where a file is signed.
      .map(p => (M().r2 && !p.video_store ? { ...p, video_store: 'r2' } : p))
      // Extra photos and videos on Ari's post (v70), when a case asks for them.
      .map(p => (M().extrasPost && p.id === 1 ? { ...p, extras: M().extrasPost === 9
        ? Array.from({ length: 9 }, (_, i) => ({ key: `1/u1/x${i}.jpg`, kind: 'photo', w: 1080, h: 1350 }))
        : [{ key: '1/u1/a.jpg', kind: 'photo', w: 1080, h: 1350 }, { key: '1/u1/b.mp4', kind: 'video', dur: 3 }] } : p))
      // Under review, or taken down (v56), for the cases about who still sees what.
      .map(p => ((M().hidden || []).includes(p.id) ? { ...p, hidden_at: new Date().toISOString() } : p))
      .map(p => ((M().removed || []).includes(p.id) ? { ...p, hidden_at: new Date().toISOString(), removed_at: new Date().toISOString() } : p)),
    wheels: M().wheel === false ? [] : [WHEEL],
    wheel_stages: M().wheel === false ? [] : STAGES,
    spins: self.__spins,
    wheel_days: self.__ticks,
    likes: self.__likes,
    reactions: self.__reacts,
    story_likes: self.__slikes,
    story_reactions: self.__sreacts,
    badges: self.__badges,
    comment_likes: self.__clikes,
    comments: self.__cmts,
    stories: self.__stories,
    flags: self.__flags,
    flag_votes: self.__fvotes,
    // A private chat is between friends, and until now nothing needed anybody to have one.
    friendships: M().friends ? [{ a: 'u1', b: 'u2' }] : [],
    messages: self.__msgs,
    message_reactions: self.__mreacts,
    chat_reads: self.__reads,
    forfeit_settlements: self.__settle,
    blocks: self.__blocks,
  }[t] || []);
  // What a real database hands back is not always the shape the page hopes for: a jsonb
  // column can be null, and a row can be missing what a newer column would have had.
  const mangle = r => M().badRows ? {...r, ...('quotas' in r ? {quotas: null} : {}), ...('results' in r ? {results: null} : {})} : r;
  const result = t => {
    const m = M();
    if (t === 'friendships') self.__calls.loads++;         // one per load(): the first query it runs
    // A project where the v27 block has not been run: the tables are simply not there. The
    // app has to draw itself without the feature rather than refuse to draw at all.
    if (m.noForfeits && t === 'forfeit_settlements') return { data: null, error: err('relation "public.forfeit_settlements" does not exist') };
    if (m.noFlagTables && (t === 'flags' || t === 'flag_votes')) {
      return { data: null, error: err('relation "public.flags" does not exist') };
    }
    // The same, for a project where the v28 block has not been run.
    if (m.noChatTables && (t === 'messages' || t === 'message_reactions' || t === 'chat_reads')) {
      return { data: null, error: err('relation "public.messages" does not exist') };
    }
    return m.queryError ? { data: null, error: err(m.queryError) } : { data: rows(t).map(mangle), error: null };
  };
  // Writes are only tracked where a test needs to see the effect; everything else just
  // resolves the way PostgREST would.
  // Searching for somebody is a filter the page builds as an or() string; the stub reads
  // it back rather than pretending, so a broken one shows up as no matches.
  const matches = (rows, or) => {
    const parts = String(or || '').split(',').map(x => /^(\w+)\.ilike\.(.*)$/.exec(x)).filter(Boolean);
    if (!parts.length) return [];
    const like = (v, pat) => new RegExp('^' + pat.split('%').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(v || '');
    return rows.filter(r => parts.some(([, col, pat]) => like(r[col], pat)));
  };
  const chain = (t, st = { filters: {} }) => {
    const run = () => {
      // Something under review (v57): the database keeps it and says so by deleting nothing,
      // which PostgREST reports as a count of 0 rather than as an error.
      if (st.op === 'delete' && (M().keepDeletes || []).includes(t)) {
        (self.__kept = self.__kept || []).push({ t, ...st.filters });
        return { data: null, error: null, count: 0 };
      }
      if (st.op === 'delete' && t === 'wheel_days') {
        self.__ticks = self.__ticks.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && t === 'reactions') {
        self.__reacts = self.__reacts.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && (t === 'story_likes' || t === 'story_reactions')) {
        const key = t === 'story_likes' ? '__slikes' : '__sreacts';
        self[key] = self[key].filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && (t === 'messages' || t === 'message_reactions')) {
        const key = t === 'messages' ? '__msgs' : '__mreacts';
        self[key] = self[key].filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && t === 'comment_likes') {
        self.__clikes = self.__clikes.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && t === 'likes') {
        self.__likes = self.__likes.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && t === 'blocks') {
        self.__blocks = self.__blocks.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      if (st.op === 'delete' && t === 'posts') self.__deletedPosts.push(st.filters.id);
      if (st.op === 'delete' && t === 'comments') {
        self.__cmts = self.__cmts.filter(x => !Object.entries(st.filters).every(([k, v]) => x[k] === v));
      }
      // update().eq() puts the row before the filter, so which post to touch is not known
      // until the query is actually run.
      if (st.op === 'update' && t === 'flag_votes' && st.row) {
        self.__fvotes = self.__fvotes.map(v =>
          Object.entries(st.filters).every(([k, x]) => v[k] === x) ? { ...v, ...st.row } : v);
      }
      if (st.op === 'update' && t === 'groups' && st.row && 'avatar_path' in st.row && st.filters.id != null) {
        self.__gpic[st.filters.id] = st.row.avatar_path;
      }
      if (st.op === 'update' && t === 'groups' && st.row && 'schedule' in st.row && st.filters.id != null) {
        self.__gsched[st.filters.id] = { schedule: st.row.schedule, per_week: st.row.per_week };
      }
      // The same rule the database has: it starts counting when it is first set.
      if (st.op === 'update' && t === 'groups' && st.row && 'forfeit' in st.row && st.filters.id != null) {
        const was = self.__gforfeit[st.filters.id] || {};
        self.__gforfeit[st.filters.id] = st.row.forfeit
          ? { forfeit: st.row.forfeit, forfeit_since: was.forfeit_since || new Date().toISOString() }
          : { forfeit: null, forfeit_since: null };
      }
      // An edit to a comment or a message, with the database's 15 minutes.
      if (st.op === 'update' && (t === 'comments' || t === 'messages') && st.row && st.filters.id != null) {
        const key = t === 'comments' ? '__cmts' : '__msgs', x = self[key].find(r => r.id === st.filters.id);
        if (x && Date.now() - Date.parse(x.created_at) > 15 * 60e3) return { data: null, error: { message: 'too late to edit' } };
        if (x) { x.body = st.row.body; x.edited_at = new Date().toISOString(); }
      }
      if (st.op === 'update' && t === 'profiles' && st.row && 'hide_seen' in st.row) self.__hideSeen = st.row.hide_seen;
      // A birthday that cannot be saved, once, when a case says so (the one-time birthday screen).
      if (st.op === 'update' && t === 'profiles' && st.row && 'birthday' in st.row && M().birthdayFails && !self.__bdFailed) {
        self.__bdFailed = true; return { data: null, error: { message: 'TypeError: Load failed' } };
      }
      if (st.op === 'update' && t === 'posts' && st.row && 'on_profile' in st.row && st.filters.id != null) {
        self.__onprofile[st.filters.id] = st.row.on_profile;
      }
      // A project that has not run v62 yet: the badges check takes 25 and up, and a 10 is
      // refused the way Postgres refuses it.
      if (st.op === 'insert' && t === 'badges' && self.__badgesBefore62 && [].concat(st.row || []).some(r => r.streak === 10))
        return { data: null, error: { code: '23514', message: 'new row for relation "badges" violates check constraint "badges_streak_check"' } };
      // A project that has not run v69 yet: flags has no amount column, and PostgREST says so.
      if (st.op === 'insert' && t === 'flags' && self.__noFlagAmount && st.row && 'amount' in st.row)
        return { data: null, error: { code: 'PGRST204', message: "Could not find the 'amount' column of 'flags' in the schema cache" } };
      if (st.or != null) return { data: matches(rows(t), st.or), error: null };
      if (st.op) return { data: null, error: null };
      const out = result(t);
      // A read with eq() on it means it: the profile grid asks for one person's posts that
      // they put on their profile, and a stub that handed back everything would be
      // answering a different question than the app asked.
      if (out.data && Object.keys(st.filters).length) {
        out.data = out.data.filter(r => Object.entries(st.filters).every(([k, v]) => r[k] === v));
      }
      // The feed asks for today and then for pages before a date, so those two are real too.
      if (out.data && st.range) out.data = out.data.filter(r => st.range.every(([op, k, v]) => op === 'gte' ? r[k] >= v : r[k] < v));
      // And a page is a page: ordered and cut where the query says, or a feed that opens on
      // its newest few would be handed everything and the paging would never be exercised.
      if (out.data && st.sort) {
        const [col, asc] = st.sort;
        out.data = [...out.data].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));
      }
      if (out.data && st.limit != null) out.data = out.data.slice(0, st.limit);
      return out;
    };
    // A test can hold a write open (self.__stall) to see what the page shows while it is
    // still in flight, rather than only after the round trip has landed.
    const p = { then: (res, rej) => Promise.resolve(
      self.__stall && st.op === 'insert' ? self.__stall.then(run) : run()).then(res, rej) };
    for (const k of ['select', 'in']) p[k] = () => chain(t, st);
    p.order = (col, opts) => chain(t, { ...st, sort: [col, !(opts && opts.ascending === false)] });
    p.limit = n => chain(t, { ...st, limit: n });
    // upsert is a write, and a read mark is the one thing the page upserts: treated as a
    // passthrough it silently kept every chat unread however many times one was opened.
    p.upsert = (row, opts = {}) => {
      if (t === 'chat_reads') self.__reads = [...self.__reads.filter(r => r.chat !== row.chat), { ...row }];
      if (t === 'push_subscriptions') self.__pushsubs = [...(self.__pushsubs || []), { ...row }];
      // Keyed on the group, the person and the day; noting one twice does nothing.
      if (t === 'forfeit_settlements') for (const r of [].concat(row)) {
        const i = self.__settle.findIndex(x => x.group_id === r.group_id && x.user_id === r.user_id && x.day === r.day);
        if (i < 0) self.__settle.push({ settled_at: null, settled_by: null, ...r });
        else if (!opts.ignoreDuplicates) self.__settle[i] = { ...self.__settle[i], ...r };
      }
      return chain(t, { ...st, op: 'upsert' });
    };
    // One row or none, which is how the page asks whether a username is taken. Without
    // this the ask threw, and a throw there reads as "free" to anybody not looking.
    const one = () => ({ then: (res, rej) => Promise.resolve(run()).then(r =>
      r.error ? r : { data: (r.data && r.data[0]) || null, error: null }).then(res, rej) });
    p.maybeSingle = one;
    p.single = one;

    p.or = expr => chain(t, { ...st, or: expr });
    p.gte = (col, val) => chain(t, { ...st, range: [...(st.range || []), ['gte', col, val]] });
    p.lt = (col, val) => chain(t, { ...st, range: [...(st.range || []), ['lt', col, val]] });
    p.eq = (col, val) => chain(t, { ...st, filters: { ...st.filters, [col]: val } });
    p.update = row => {
      self.__edits.push({ table: t, ...row });
      return chain(t, { ...st, op: 'update', row });
    };
    p.insert = row => {
      if (t === 'invites') self.__invited = { ...row };
      if (t === 'likes') self.__likes.push({ ...row });
      if (t === 'reactions') self.__reacts.push({ ...row });
      if (t === 'comment_likes') self.__clikes.push({ ...row });
      if (t === 'story_likes') self.__slikes.push({ ...row });
      if (t === 'story_reactions') self.__sreacts.push({ ...row });
      // Badges go up one row at a time now, but a set still works the way it always did.
      if (t === 'badges' && !(self.__badgesBefore62 && [].concat(row).some(r => r.streak === 10)))
        for (const r of [].concat(row)) self.__badges.push({ earned_at: new Date().toISOString(), ...r });
      if (t === 'comments') self.__cmts.push({ id: 700 + self.__cmts.length, created_at: new Date().toISOString(), ...row });
      if (t === 'wheel_days') self.__ticks.push({ ...row });
      // A project that has not run v70: the column for extra photos and videos is not there,
      // and PostgREST says so the way it does for any column it has never heard of.
      if (t === 'posts' && row.extras && M().noExtrasCol) {
        self.__extrasRefused = (self.__extrasRefused || 0) + 1;
        return { then: (res, rej) => Promise.resolve({ data: null, error: { code: 'PGRST204', message: "Could not find the 'extras' column of 'posts' in the schema cache" } }).then(res, rej) };
      }
      if (t === 'posts') self.__posts.push({ id: 500 + self.__posts.length, created_at: new Date().toISOString(), caption: '', ...row });
      if (t === 'stories') self.__stories.push({ id: 600 + self.__stories.length, created_at: new Date().toISOString(), body: null, media_path: null, style: {}, ...row });
      if (t === 'flags' && !(self.__noFlagAmount && 'amount' in row)) {
        const id = 800 + self.__flags.length;
        // Four hours off, standing in for three before the flagged person's midnight, and
        // ignoring whatever the page sent, the same as the trigger does.
        self.__flags.push({ ...row, id, created_at: new Date().toISOString(),
          closes_at: new Date(Date.now() + 4 * 3600e3).toISOString(), outcome: null, closed_at: null });
        self.__fvotes.push({ flag_id: id, user_id: row.by_user, agree: true });   // raising one is a vote
      }
      if (t === 'flag_votes') self.__fvotes.push({ ...row });
      if (t === 'messages') self.__msgs.push({ id: 900 + self.__msgs.length, created_at: new Date().toISOString(),
        group_id: null, a: null, b: null, ...row });
      if (t === 'message_reactions') self.__mreacts.push({ ...row });
      if (t === 'reports') self.__reports.push({ ...row });
      if (t === 'blocks') self.__blocks.push({ by_user: 'u1', ...row });
      return chain(t, { ...st, op: 'insert', row });
    };
    p.delete = () => chain(t, { ...st, op: 'delete' });
    return p;
  };
  // What an rpc actually does. Standalone so rpc() can hand back a thenable that runs it.
  const rpcRun = async (fn, args) => {
    // v72: a phone's push endpoint changes hands. noPushRpc is a project that has not run it
    // yet (PostgREST's "no such function"); releaseHangs is a connection that never answers.
    if ((fn === 'claim_push' || fn === 'release_push') && M().noPushRpc)
      return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } };
    if (fn === 'claim_push') {
      (self.__pushcalls = self.__pushcalls || []).push({ fn, ...args, uid: 'u1' });
      self.__pushsubs = [...(self.__pushsubs || []).filter(x => x.endpoint !== args.p_endpoint),
        { endpoint: args.p_endpoint, user_id: 'u1', p256dh: args.p_p256dh, auth: args.p_auth }];
      return { data: null, error: null };
    }
    if (fn === 'release_push') {
      (self.__pushcalls = self.__pushcalls || []).push({ fn, ...args, uid: 'u1' });
      if (M().releaseHangs) return new Promise(() => {});
      self.__pushsubs = (self.__pushsubs || []).filter(x => !(x.endpoint === args.p_endpoint && x.user_id === 'u1'));
      return { data: null, error: null };
    }
    // An invite that travels as a link. GOOD_CODE is the one the fixture group answers to;
    // anything else is a link that has been rotated out from under whoever forwarded it.
    if (fn === 'mute_group') { self.__muted[args.gid] = !!args.on_off; return { data: null, error: null }; }
    // A person's link, as opposed to the group's: it knows who sent it, so joining through
    // it makes a friendship as well as a membership.
    if (fn === 'my_invite_code') return { data: MY_CODE, error: null };
    if (fn === 'code_group') {
      const hit = args.code === GOOD_CODE || args.code === SAM_CODE;
      return { data: hit ? [{ id: 1, name: 'Mornings', inviter: args.code === SAM_CODE ? 'Sam' : null,
        quotas: [{ metric: 'pushups', target: 50 }], members: 2 }] : [], error: null };
    }
    // Creating a group, which here means becoming a member of the one fixture group: the
    // same outcome the real function has for somebody who had none.
    if (fn === 'create_group') { self.__joined = true; return { data: 1, error: null }; }
    if (fn === 'group_code') return { data: GOOD_CODE, error: null };
    if (fn === 'join_by_code') {
      if (args.code !== GOOD_CODE && args.code !== SAM_CODE) return { data: null, error: { message: 'that invite link is not valid' } };
      self.__joined = true;
      if (args.code === SAM_CODE) self.__friended = 'u2';
      return { data: 1, error: null };
    }
    // The connection dropping on the first try, the way a weak one does.
    if (fn === 'spin' && M().spinDrop && !self.__spinDropped) { self.__spinDropped = true; return { data: null, error: { message: 'TypeError: Load failed' } }; }
    if (fn === 'spin') {
      const cycle = Math.floor((Math.round(Date.parse(args.p_day) / 864e5) - Math.round(Date.parse(WHEEL.starts_on) / 864e5)) / WHEEL.every_days);
      const had = self.__spins.find(sp => sp.wheel_id === args.p_wheel && sp.user_id === 'u1' && sp.cycle === cycle);
      if (had && !had.sat_out) return { data: had, error: null };
      if (had) self.__spins = self.__spins.filter(sp => sp !== had);
      const results = STAGES.map(st => {
        const i = M().pick != null ? M().pick % st.segments.length : Math.floor(Math.random() * st.segments.length);
        return { seq: st.seq, kind: st.kind, label: st.label, value: st.segments[i], i, segs: st.segments };
      });
      const days = results.find(r => r.kind === 'days');
      const sp = { id: self.__spins.length + 1, wheel_id: args.p_wheel, user_id: 'u1', cycle,
        results, days_required: days ? Math.min(+days.value, WHEEL.every_days) : 1, sat_out: false,
        created_at: new Date().toISOString() };
      self.__spins.push(sp);
      return { data: sp, error: null };
    }
    if (fn === 'sit_out') {
      const cycle = Math.floor((Math.round(Date.parse(args.p_day) / 864e5) - Math.round(Date.parse(WHEEL.starts_on) / 864e5)) / WHEEL.every_days);
      const had = self.__spins.find(sp => sp.wheel_id === args.p_wheel && sp.user_id === 'u1' && sp.cycle === cycle);
      if (had) return { data: had, error: null };      // never overwrites a result
      const sp = { id: self.__spins.length + 1, wheel_id: args.p_wheel, user_id: 'u1', cycle,
        results: [], days_required: 0, sat_out: true, created_at: new Date().toISOString() };
      self.__spins.push(sp);
      return { data: sp, error: null };
    }
    if (fn === 'use_challenge') {
      const sp = self.__spins.find(x => x.id === args.p_spin);
      if (sp) sp.challenge_override = args.p_text;
      return { data: sp, error: null };
    }
    // Finding, asking, answering, leaving and deleting (v74). What was asked is kept, and a
    // case can say what comes back or what is refused.
    if (['find_groups', 'groups_of_person', 'ask_to_join', 'cancel_join', 'join_requests_for_me', 'answer_join', 'leave_group', 'delete_group'].includes(fn)) {
      if (fn !== 'join_requests_for_me') (self.__crew = self.__crew || []).push({ fn, ...args });
      const no = (M().crewRefuse || {})[fn];
      if (no) return { data: null, error: no };
      if (fn === 'find_groups') return { data: M().found || { groups: [], people: [] }, error: null };
      if (fn === 'groups_of_person') return { data: M().theirs || [], error: null };
      if (fn === 'ask_to_join') return { data: 'requested', error: null };
      if (fn === 'join_requests_for_me') return { data: (M().asks || []).filter(a => !(self.__crew || []).some(c => c.fn === 'answer_join' && c.p_id === a.id)), error: null };
      if (fn === 'leave_group') return { data: 'left', error: null };
      return { data: null, error: null };
    }
    if (fn === 'save_wheel') { self.__saved = args; return { data: 1, error: null }; }
    self.__rpcs.push(fn);
    // The record of agreeing: what the app sent, kept so a case can see it.
    if (fn === 'am_moderator') return { data: !!M().mod, error: null };
    if (fn === 'admin_agreements') {
      if (!M().mod) return { data: null, error: { code: '42501', message: 'only a moderator can see this' } };
      const rec = (v, at, how, extra = {}) => ({ at, version: v, method: how, ip: '203.0.113.7', device: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', build: 'quota-v140', sha256: 'a'.repeat(64), ...extra });
      // Ari is on whatever the terms are now, read off the page, so bumping TERMS_VERSION
      // does not quietly move Ari off them and break the count.
      const cur = typeof TERMS_VERSION === 'string' ? TERMS_VERSION : '2026-10-15';
      return { data: [
        { user_id: 'u1', username: 'ari', display_name: 'Ari', email: 'ari@example.com', joined: '2026-09-01T00:00:00Z', account_exists: true,
          last_version: cur, last_at: '2026-10-15T21:00:00Z', last_method: 'reaccept', records: 2,
          history: [rec(cur, '2026-10-15T21:00:00Z', 'reaccept'), rec('2026-09-30', '2026-09-30T10:00:00Z', 'backfill', { ip: null, device: null })] },
        { user_id: 'u2', username: 'sam', display_name: 'Sam', email: 'sam@example.com', joined: '2026-09-02T00:00:00Z', account_exists: true,
          last_version: '2026-09-30', last_at: '2026-09-30T10:00:00Z', last_method: 'backfill', records: 1, history: [rec('2026-09-30', '2026-09-30T10:00:00Z', 'backfill')] },
        { user_id: 'u9', username: 'gone', display_name: null, email: 'gone@example.com', joined: null, account_exists: false,
          last_version: '2026-09-30', last_at: '2026-09-29T10:00:00Z', last_method: 'signup', records: 1, history: [rec('2026-09-30', '2026-09-29T10:00:00Z', 'signup')] },
      ], error: null };
    }
    // Friends in common (v54): whatever the case says each person has with you.
    if (fn === 'mutual_friends') {
      if (M().noV54) return { data: null, error: err('function public.mutual_friends does not exist') };
      const mf = M().mutuals || {};
      return { data: (args.p_ids || []).filter(id => mf[id]).map(id => ({ id, friends: mf[id] })), error: null };
    }
    // Who has read a chat and when (v54), from the case, or as a test sets it later.
    if (fn === 'chat_seen') {
      if (M().noV54) return { data: null, error: err('function public.chat_seen does not exist') };
      self.__seenAsked = (self.__seenAsked || 0) + 1;
      return { data: ((self.__chatSeen || M().chatSeen || {})[args.p_chat]) || [], error: null };
    }
    // Moderation (v56). The cards, the badge, the other moderator's name, and the numbers of
    // somebody else's post that is waiting on a decision.
    if (fn === 'mod_reports') {
      if (!M().mod) return { data: null, error: { code: '42501', message: 'only a moderator can see this' } };
      return { data: JSON.parse(JSON.stringify(args.status === 'done' ? self.__modDone : self.__modOpen)), error: null };
    }
    if (fn === 'mod_open_count') return { data: M().mod ? self.__modOpen.length : 0, error: null };
    if (fn === 'mod_names') return { data: M().mod ? ['Justin'] : [], error: null };
    if (fn === 'held_posts') return { data: M().held || [], error: null };
    if (fn === 'lift_suspension') { self.__lifted = args.p_user; return { data: null, error: null }; }
    if (fn === 'record_consent') { self.__consents = [...(self.__consents || []), args]; return { data: new Date().toISOString(), error: null }; }
    if (fn === 'my_files') return { data: [{ bucket: 'proof', path: '1/u1/p.mp4' }, { bucket: 'proof', path: '9/u1/left.mp4' }], error: null };
    if (fn === 'delete_account') return M().deleteFails ? { data: null, error: err('network is down') } : { data: null, error: null };
    return { data: null, error: null };
  };

  self.supabase = {
    createClient: () => ({
      auth: {
        getSession: async () => M().hang ? new Promise(() => {}) : { data: { session: M().session || null }, error: null },
        refreshSession: async () => {
          const m = M();
          if (!m.refreshOk) return { data: { session: null }, error: err('refresh failed') };
          m.queryError = null; m.session = { user: { id: 'u1' } };
          return { data: { session: m.session }, error: null };
        },
        onAuthStateChange: cb => { self.__authCb = cb; return { data: { subscription: { unsubscribe() {} } } }; },
        signOut: async () => ({ error: null }),
        // Signing up, confirming and resetting, recorded so a test can see what the page
        // asked for rather than only what it drew afterwards.
        getUser: async () => ({ data: { user: { id: 'u1', email: M().email ?? 'ari@example.com', user_metadata: M().meta || {} } }, error: null }),
        // Off to Apple or Google. A real one leaves the page; here it is only written down.
        signInWithOAuth: async (args) => { (self.__oauth = self.__oauth || []).push({ ...args }); return { data: {}, error: null }; },
        // The ID token from the phone's own Apple or Google sheet, traded for a session.
        signInWithIdToken: async (args) => {
          (self.__idTokens = self.__idTokens || []).push({ ...args });
          if (M().idTokenError) return { data: {}, error: err(M().idTokenError) };
          M().session = { user: { id: 'u1' } };
          return { data: { session: M().session, user: { id: 'u1', user_metadata: M().meta || {} } }, error: null };
        },
        // A code to log in with. Refused only when a test says so, the way a real one is
        // refused for going too fast.
        signInWithOtp: async (args) => { (self.__otpSends = self.__otpSends || []).push({ ...args });
          return { data: {}, error: M().otpSendError ? err(M().otpSendError) : null }; },
        signUp: async (args) => {
          self.__signups.push({ ...args });
          if (M().signUpError) return { data: {}, error: err(M().signUpError) };
          // An address that already has an account: no error, no email, no identities.
          if (M().emailTaken) return { data: { session: null, user: { id: 'u9', identities: [] } }, error: null };
          // Confirmation is on, so a fresh signup has no session behind it.
          return { data: { session: M().confirmOff ? { user: { id: 'u1' } } : null, user: { id: 'u1' } }, error: null };
        },
        signInWithPassword: async (args) => {
          self.__logins.push({ ...args });
          if (M().unconfirmed) return { data: {}, error: err('Email not confirmed') };
          if (M().loginError) return { data: {}, error: Object.assign(err('Invalid login credentials'), { status: 400 }) };
          return { data: { session: { user: { id: 'u1' } } }, error: null };
        },
        setSession: async (args) => { self.__sessions.push({ ...args }); return { data: {}, error: null }; },
        resend: async (args) => { self.__resends.push({ ...args }); return { data: {}, error: null }; },
        resetPasswordForEmail: async (email, opts) => { self.__resets.push({ email, ...opts }); return { data: {}, error: null }; },
        updateUser: async (args) => { self.__userEdits.push({ ...args }); return { data: {}, error: M().updateError ? err(M().updateError) : null }; },
        // The code from the email. A wrong one is refused the way the real one refuses it;
        // a right one leaves a session behind, which is the whole point of typing it.
        verifyOtp: async (args) => {
          self.__otps.push({ ...args });
          if (M().otpError) return { data: {}, error: err(M().otpError) };
          M().session = { user: { id: 'u1' } };
          return { data: { session: M().session, user: { id: 'u1' } }, error: null };
        },
      },
      from: t => chain(t),
      // A thenable and not a Promise, which is what the real library hands back: it has
      // then() and neither catch() nor finally(). A stub that returned a real Promise was
      // more forgiving than the thing it stands for, and let `sb.rpc(...).catch(...)` ship —
      // it threw at the top of the load on a real phone and took the whole app down.
      rpc: (fn, args) => ({ then: (res, rej) => rpcRun(fn, args).then(res, rej) }),
      storage: { from: bucket => ({
        // A real one hands back an address that names the file, which is how a test can
        // tell whose picture is on screen. It stayed empty here until a group needed one.
        getPublicUrl: path => ({ data: { publicUrl: `https://stub.invalid/${bucket}/${path}` } }),
        // Uploading was never stubbed at all, so the one path that puts a picture into a
        // bucket ran in no test. What went up and where is recorded rather than kept.
        upload: async (path, file, opts) => {
          self.__uploads = [...(self.__uploads || []), { bucket, path, type: (opts && opts.contentType) || (file && file.type) }];
          return M().uploadFails ? { data: null, error: err('storage said no') } : { data: { path }, error: null };
        },
        remove: async paths => { self.__removed = [...(self.__removed || []), ...paths]; return { data: null, error: null }; },
        // A folder, the way deleting an account asks for everybody's own pictures.
        list: async folder => ({ data: bucket === 'avatars' ? [{ name: 'me.jpg' }] : [], error: null }),
        // One signed URL per post, in order, the way the page consumes them. A real
        // bucket refuses a path whose file is gone, and hands back a row with no URL on it.
        // A clip's still (its path with .jpg on the end) is only there when a case says so,
        // the way a clip posted before stills existed has none.
        createSignedUrls: async paths => ({ data: paths.map(x => M().noSign || (/\.(mp4|webm|mov)\.jpg$/i.test(x) && !M().posters)
          ? { signedUrl: null, error: 'not found' }
          : { signedUrl: /\.jpg$/i.test(x) && /\.(mp4|webm|mov)\.jpg$/i.test(x) ? 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' : 'data:video/mp4;base64,' }), error: null }),
        // The one-at-a-time version, used to replace a URL that has expired or failed.
        createSignedUrl: async () => { self.__resigned = (self.__resigned || 0) + 1;
          return M().resignFails ? { data: null, error: new Error('nope') }
                                 : { data: { signedUrl: 'data:video/mp4;base64,' }, error: null }; },
      }) },
      // The media function, which signs everything on R2. Answers the way the real one does,
      // with URLs a test can see: a clip or a picture is the same data URL the bucket gives,
      // a still is there only when a case says so, and an upload goes to /r2put/ on the test
      // server, which takes it the way R2 takes a presigned PUT.
      functions: { invoke: async (name, opts) => {
        (self.__invokes = self.__invokes || []).push({ name, ...(opts || {}) });
        const b = (opts && opts.body) || {};
        if (name === 'moderation') {
          if (b.action === 'polish') {
            // Out of credit, or anything else: the function itself falls back, but a call that
            // fails outright must be just as quiet.
            if (M().polishDown) return { data: null, error: Object.assign(new Error('Edge Function returned a non-2xx status code'),
              { name: 'FunctionsHttpError', context: { status: 500, json: async () => ({ error: 'something went wrong' }) } }) };
            return { data: { polished: `Polished: ${b.raw}` }, error: null };
          }
          if (b.action === 'decide') {
            self.__decisions.push(b);
            const i = self.__modOpen.findIndex(r => r.id === b.report_id);
            if (i >= 0) self.__modDone.unshift({ ...self.__modOpen.splice(i, 1)[0], resolution: b.decision, resolved_at: new Date().toISOString(),
              decided_by_name: 'Ari', polished_reason: b.polished || null, email_sent_at: b.decision === 'removed' ? new Date().toISOString() : null });
            return { data: { result: { strike_no: 2 }, email: { sent: b.decision === 'removed', error: null }, pushed: 1 }, error: null };
          }
          if (b.action === 'retry_email') { self.__retried = b.report_id; return { data: { sent: true, error: null }, error: null }; }
          return { data: null, error: null };
        }
        if (name !== 'media') return { data: null, error: null };
        if (M().mediaDown) return { data: null, error: Object.assign(new Error('Failed to send a request to the Edge Function'), { name: 'FunctionsFetchError' }) };
        if (b.action === 'sign-view') {
          const one = x => M().noSign || (/\.(mp4|webm|mov)\.jpg$/i.test(x) && !M().posters) ? null
            : /\.(mp4|webm|mov)\.jpg$/i.test(x) ? 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' : 'data:video/mp4;base64,';
          self.__r2signs = (self.__r2signs || 0) + 1;
          return { data: { urls: Object.fromEntries((b.paths || []).map(x => [x, one(x)])), until: Date.now() + 5400e3 }, error: null };
        }
        if (b.action === 'sign-upload') {
          if (M().signTooBig) return { data: null, error: Object.assign(new Error('Edge Function returned a non-2xx status code'),
            { name: 'FunctionsHttpError', context: { status: 400, json: async () => ({ error: 'too big' }) } }) };
          if (M().signRefused) return { data: null, error: Object.assign(new Error('Edge Function returned a non-2xx status code'),
            { name: 'FunctionsHttpError', context: { status: 403, json: async () => ({ error: 'not a member of that group' }) } }) };
          const key = b.story ? `stories/u1/${Date.now()}.${b.ext}` : `${b.group_id}/u1/${Date.now()}.${b.ext}`;
          const hdr = (type, n) => ({ 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Length': String(n) });
          (self.__signedUploads = self.__signedUploads || []).push({ ...b, key });
          return { data: { key, url: `${location.origin}/r2put/${key}?X-Amz-Signature=stub`, headers: hdr(b.contentType, b.size),
            thumb: b.thumbSize ? { key: `${key}.jpg`, url: `${location.origin}/r2put/${key}.jpg?X-Amz-Signature=stub`, headers: hdr('image/jpeg', b.thumbSize) } : null,
            expiresIn: 600 }, error: null };
        }
        if (b.action === 'delete') { self.__r2removed = [...(self.__r2removed || []), ...(b.paths || [])]; return { data: { deleted: b.paths || [], refused: [] }, error: null }; }
        return { data: null, error: null };
      } },
      // Enough of a realtime channel to drive the app with: a test pushes a row through
      // self.__live(table, payload) and everything downstream of it runs for real. With
      // noRealtime the whole thing is missing, which is what a project that has not turned
      // it on in the dashboard looks like.
      channel: M().noRealtime ? undefined : () => {
        const on = [];
        const ch = {
          on: (_kind, opts, cb) => { on.push({ table: opts && opts.table, cb }); return ch; },
          subscribe: cb => { if (cb) cb(M().liveFails ? 'CHANNEL_ERROR' : 'SUBSCRIBED'); return ch; },
        };
        self.__live = (table, payload) => on.filter(h => h.table === table).forEach(h => h.cb(payload));
        self.__liveTables = () => on.map(h => h.table);
        return ch;
      },
      removeChannel: () => { self.__live = null; },
    }),
  };
})();
