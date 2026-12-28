-- Quota database. Paste this whole file into Supabase → SQL Editor → Run.

-- profiles: one row per account, created automatically on signup
create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  username text unique not null check (username ~ '^[a-z0-9_]{3,20}$'),
  created_at timestamptz default now()
);

create table public.groups (
  id bigint generated always as identity primary key,
  name text not null,
  goal text not null default '',
  quotas jsonb not null,               -- [{"metric":"pushups","target":100}]
  created_by uuid references public.profiles on delete set null,
  created_at timestamptz default now()
);

create table public.group_members (
  group_id bigint references public.groups on delete cascade,
  user_id uuid references public.profiles on delete cascade,
  primary key (group_id, user_id)
);

-- one row per friendship, a < b so a pair can only exist once
create table public.friendships (
  a uuid references public.profiles on delete cascade,
  b uuid references public.profiles on delete cascade,
  primary key (a, b),
  check (a < b)
);

create table public.invites (
  id bigint generated always as identity primary key,
  type text not null check (type in ('friend', 'group')),
  from_user uuid not null references public.profiles on delete cascade,
  to_user uuid not null references public.profiles on delete cascade,
  group_id bigint references public.groups on delete cascade,
  created_at timestamptz default now(),
  check (from_user <> to_user),
  check ((type = 'group') = (group_id is not null))
);
create unique index invites_once on public.invites (type, from_user, to_user, coalesce(group_id, 0));

create table public.posts (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.groups on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  metric text not null,
  amount int not null check (amount > 0),
  caption text not null default '',
  video_path text not null,            -- storage path: <group_id>/<user_id>/<file>
  day date not null,                   -- the poster's local calendar day
  created_at timestamptz default now()
);
create index posts_group_day on public.posts (group_id, day);

-- create a profile row whenever someone signs up (username comes from signUp metadata)
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username) values (new.id, lower(new.raw_user_meta_data->>'username'));
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- helper used by every policy below. security definer so policies don't recurse.
create function public.is_member(gid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.group_members where group_id = gid and user_id = auth.uid());
$$;

create function public.create_group(p_name text, p_goal text, p_quotas jsonb) returns bigint
language plpgsql security definer set search_path = public as $$
declare gid bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into public.groups (name, goal, quotas, created_by) values (p_name, p_goal, p_quotas, auth.uid()) returning id into gid;
  insert into public.group_members (group_id, user_id) values (gid, auth.uid());
  return gid;
end $$;

-- only the invited person can accept; does both sides of the write in one go
create function public.accept_invite(invite_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare i public.invites;
begin
  select * into i from public.invites where id = invite_id and to_user = auth.uid();
  if i.id is null then raise exception 'invite not found'; end if;
  if i.type = 'friend' then
    insert into public.friendships (a, b) values (least(i.from_user, i.to_user), greatest(i.from_user, i.to_user)) on conflict do nothing;
  else
    insert into public.group_members (group_id, user_id) values (i.group_id, i.to_user) on conflict do nothing;
  end if;
  delete from public.invites where id = invite_id;
end $$;

-- row level security: who can see and change what
alter table public.profiles enable row level security;
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.friendships enable row level security;
alter table public.invites enable row level security;
alter table public.posts enable row level security;

create policy "usernames are public" on public.profiles for select using (true);

create policy "members and invitees see the group" on public.groups for select
  using (public.is_member(id) or exists (select 1 from public.invites i where i.group_id = groups.id and i.to_user = auth.uid()));
create policy "members edit the group" on public.groups for update using (public.is_member(id));

create policy "members see the member list" on public.group_members for select using (public.is_member(group_id));
create policy "leave a group" on public.group_members for delete using (user_id = auth.uid());

create policy "see own friendships" on public.friendships for select using (auth.uid() in (a, b));
create policy "unfriend" on public.friendships for delete using (auth.uid() in (a, b));

create policy "see own invites" on public.invites for select using (auth.uid() in (from_user, to_user));
create policy "send invites" on public.invites for insert with check (from_user = auth.uid() and (type = 'friend' or public.is_member(group_id)));
create policy "cancel or decline invites" on public.invites for delete using (auth.uid() in (from_user, to_user));

create policy "members see posts" on public.posts for select using (public.is_member(group_id));
create policy "members post" on public.posts for insert with check (user_id = auth.uid() and public.is_member(group_id));
create policy "delete own posts" on public.posts for delete using (user_id = auth.uid());

-- video storage: private bucket, files live at <group_id>/<user_id>/<file>
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('proof', 'proof', false, 52428800, array['video/*']);
create policy "members watch proof" on storage.objects for select
  using (bucket_id = 'proof' and public.is_member(((storage.foldername(name))[1])::bigint));
create policy "members upload own proof" on storage.objects for insert
  with check (bucket_id = 'proof' and (storage.foldername(name))[2] = auth.uid()::text and public.is_member(((storage.foldername(name))[1])::bigint));
create policy "delete own proof" on storage.objects for delete
  using (bucket_id = 'proof' and (storage.foldername(name))[2] = auth.uid()::text);

-- ============================================================
-- v2 (redesign): comments on posts. Safe to run on an existing project.
-- ============================================================
create table if not exists public.comments (
  id bigint generated always as identity primary key,
  post_id bigint not null references public.posts on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  body text not null check (length(body) between 1 and 500),
  created_at timestamptz default now()
);
create index if not exists comments_post on public.comments (post_id);
alter table public.comments enable row level security;
drop policy if exists "members see comments" on public.comments;
drop policy if exists "members comment" on public.comments;
drop policy if exists "delete own comments" on public.comments;
create policy "members see comments" on public.comments for select
  using (public.is_member((select group_id from public.posts where id = post_id)));
create policy "members comment" on public.comments for insert
  with check (user_id = auth.uid() and public.is_member((select group_id from public.posts where id = post_id)));
create policy "delete own comments" on public.comments for delete using (user_id = auth.uid());

-- ============================================================
-- v3 (profile): display name + profile picture. Safe to run on an existing project.
-- ============================================================
alter table public.profiles add column if not exists display_name text check (length(display_name) between 1 and 40);
alter table public.profiles add column if not exists avatar_path text;
drop policy if exists "edit own profile" on public.profiles;
create policy "edit own profile" on public.profiles for update using (id = auth.uid()) with check (id = auth.uid());
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('avatars', 'avatars', true, 5242880, array['image/*']) on conflict (id) do nothing;
drop policy if exists "avatars are public" on storage.objects;
drop policy if exists "upload own avatar" on storage.objects;
drop policy if exists "replace own avatar" on storage.objects;
drop policy if exists "delete own avatar" on storage.objects;
create policy "avatars are public" on storage.objects for select using (bucket_id = 'avatars');
create policy "upload own avatar" on storage.objects for insert with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "replace own avatar" on storage.objects for update using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "delete own avatar" on storage.objects for delete using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

-- ============================================================
-- v4 (push): notify a group when someone posts. Safe to run on an existing project.
-- Replace <HOOK_SECRET> with the same value you set as the function's HOOK_SECRET.
-- ============================================================

-- one row per installed app; the endpoint is unique per device+install
create table if not exists public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references public.profiles on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz default now()
);
create index if not exists push_subscriptions_user on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;
drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- pg_net lets a trigger call the edge function without blocking the insert
create extension if not exists pg_net;

create or replace function public.notify_group_of_post() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', '<HOOK_SECRET>'),
    body    := jsonb_build_object('record', to_jsonb(new))
  );
  return new;
end $$;

drop trigger if exists posts_notify on public.posts;
create trigger posts_notify after insert on public.posts
  for each row execute function public.notify_group_of_post();

-- ============================================================
-- v5 (recovery codes): reset a forgotten password without email.
-- Safe to run on an existing project.
-- ============================================================

-- One row per issued code. Only the recovery edge function, running as the service
-- role, ever touches these tables. RLS is on with no policies at all, which means the
-- anon and authenticated keys can read and write exactly nothing here.
create table if not exists public.recovery_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  code_hash text not null,          -- sha-256 of the code; the code itself is shown once and never stored
  used_at timestamptz,
  created_at timestamptz default now()
);
create index if not exists recovery_codes_unused on public.recovery_codes (user_id, code_hash) where used_at is null;
alter table public.recovery_codes enable row level security;

-- Failed redeem attempts, so a known username can't be brute-forced against the code space.
create table if not exists public.recovery_attempts (
  id bigint generated always as identity primary key,
  key text not null,                -- 'u:<username>' or 'ip:<address>'
  at timestamptz not null default now()
);
create index if not exists recovery_attempts_key_at on public.recovery_attempts (key, at desc);
alter table public.recovery_attempts enable row level security;

-- ============================================================
-- v6 (wheels): a group can make everyone spin a wheel on a schedule.
-- Safe to run on an existing project.
-- ============================================================

-- A wheel is a CHAIN of stages spun together on one schedule: usually "what is the
-- challenge" followed by "for how many days". The chain is the thing that has a cadence,
-- a reminder and a spin; the stages are what you actually see spin, one after another.
-- A group can have several chains, each on its own schedule.
create table if not exists public.wheels (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.groups on delete cascade,
  name text not null check (length(name) between 1 and 40),
  every_days int not null check (every_days between 1 and 60),
  starts_on date not null,             -- the anchor. cycle n runs from starts_on + n*every_days
  remind_hour int not null default 8 check (remind_hour between 0 and 23),
  breaks_streak boolean not null default false,   -- does missing the challenge break the group streak
  active boolean not null default true,
  created_by uuid references public.profiles on delete set null,
  created_at timestamptz default now()
);
create index if not exists wheels_group on public.wheels (group_id) where active;

create table if not exists public.wheel_stages (
  id bigint generated always as identity primary key,
  wheel_id bigint not null references public.wheels on delete cascade,
  seq int not null,                    -- 0 spins first, then 1, and so on
  kind text not null check (kind in ('challenge', 'days')),
  label text not null default '',
  segments jsonb not null,             -- challenge: ["100 burpees", ...]   days: [0, 1, 2, 3]
  unique (wheel_id, seq),
  check (jsonb_typeof(segments) = 'array' and jsonb_array_length(segments) between 2 and 24)
);

-- One row per person per chain per cycle. This is the record of what you got, written
-- BEFORE the wheel is animated: the client draws whatever this says. Force-quitting
-- mid-spin, a dropped connection or a second tap all land on the same result, so there
-- is no way to spin until you like the answer.
create table if not exists public.spins (
  id bigint generated always as identity primary key,
  wheel_id bigint not null references public.wheels on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  cycle int not null,
  results jsonb not null,              -- [{"seq":0,"kind":"challenge","label":"…","value":"100 burpees"}, …]
  days_required int not null default 1 check (days_required >= 0),
  created_at timestamptz default now(),
  unique (wheel_id, user_id, cycle)
);
create index if not exists spins_wheel_cycle on public.spins (wheel_id, cycle);

-- Ticking off a day you did the challenge. Any day inside the cycle counts.
create table if not exists public.wheel_days (
  spin_id bigint not null references public.spins on delete cascade,
  day date not null,
  primary key (spin_id, day)
);

-- ---- helpers

-- Which cycle a date falls in. Negative before the chain starts, which is how "not
-- running yet" is expressed without a second column.
create or replace function public.wheel_cycle(w public.wheels, d date) returns int
language sql immutable as $$ select floor((d - w.starts_on)::numeric / w.every_days)::int $$;

-- The chains in a group that are due right now and that this person has not spun.
-- Used by the barrier below and by the app to decide what to put in front of you.
create or replace function public.unspun(gid bigint, uid uuid, d date) returns setof public.wheels
language sql stable security definer set search_path = public as $$
  select w.* from public.wheels w
  where w.group_id = gid and w.active and d >= w.starts_on
    and not exists (
      select 1 from public.spins s
      where s.wheel_id = w.id and s.user_id = uid and s.cycle = public.wheel_cycle(w, d)
    )
$$;

-- ---- spinning
-- The server picks the segment, not the browser. Two reasons: the result cannot be
-- chosen by editing the page, and the row exists before anyone has seen it.
-- Re-running this for a cycle already spun returns the original row untouched.
create or replace function public.spin(p_wheel bigint, p_day date default null)
returns public.spins
language plpgsql security definer set search_path = public as $$
declare
  w public.wheels;
  d date;
  c int;
  st public.wheel_stages;
  picked jsonb := '[]'::jsonb;
  value jsonb;
  idx int;
  req int := 1;
  out public.spins;
begin
  select * into w from public.wheels where id = p_wheel;
  if not found or not w.active then raise exception 'no such wheel'; end if;
  if not public.is_member(w.group_id) then raise exception 'not a member of that group'; end if;

  -- The caller's own calendar day, the way posts already work, but never more than a day
  -- away from the server's, so a wrong clock cannot spin a cycle that has not arrived.
  d := coalesce(p_day, current_date);
  if d > current_date + 1 or d < current_date - 1 then d := current_date; end if;
  if d < w.starts_on then raise exception 'that wheel has not started yet'; end if;
  c := public.wheel_cycle(w, d);

  for st in select * from public.wheel_stages where wheel_id = w.id order by seq loop
    idx := floor(random() * jsonb_array_length(st.segments))::int;
    value := st.segments -> idx;
    -- 'i' is which slice, so the wheel can be animated to the answer it already has.
    -- 'segs' is the slices as they were, so editing the wheel later cannot rewrite the
    -- picture of a spin somebody already did.
    picked := picked || jsonb_build_object('seq', st.seq, 'kind', st.kind, 'label', st.label,
                                           'value', value, 'i', idx, 'segs', st.segments);
    -- A day stage says how many days the challenge has to be done on. Never more days
    -- than the cycle is long, whatever someone typed onto the wheel.
    if st.kind = 'days' then req := least(greatest(coalesce((value #>> '{}')::int, 1), 0), w.every_days); end if;
  end loop;

  insert into public.spins (wheel_id, user_id, cycle, results, days_required)
  values (w.id, auth.uid(), c, picked, req)
  on conflict (wheel_id, user_id, cycle) do nothing;

  select * into out from public.spins where wheel_id = w.id and user_id = auth.uid() and cycle = c;
  return out;
end $$;

-- ---- creating and editing
-- Stages are replaced wholesale on an edit; spins keep their own snapshot, so history is
-- not touched by it.
create or replace function public.save_wheel(
  p_id bigint, p_group bigint, p_name text, p_every int, p_starts date,
  p_hour int, p_breaks boolean, p_stages jsonb
) returns bigint
language plpgsql security definer set search_path = public as $$
declare wid bigint; st jsonb; seg jsonb; n int; existing public.wheels;
begin
  if not public.is_member(p_group) then raise exception 'not a member of that group'; end if;
  if p_every < 1 or p_every > 60 then raise exception 'a wheel has to be spun somewhere between every day and every 60 days'; end if;
  if jsonb_array_length(p_stages) < 1 then raise exception 'a wheel needs something on it'; end if;

  for st in select value from jsonb_array_elements(p_stages) loop
    n := jsonb_array_length(st->'segments');
    if n < 2 or n > 24 then raise exception 'each wheel needs between 2 and 24 slices, got %', n; end if;
    -- A day wheel can only ask for days the cycle actually contains.
    if st->>'kind' = 'days' then
      for seg in select value from jsonb_array_elements(st->'segments') loop
        if (seg #>> '{}') !~ '^[0-9]+$' or (seg #>> '{}')::int > p_every then
          raise exception 'a day wheel spun every % days cannot ask for %', p_every, seg #>> '{}';
        end if;
      end loop;
    end if;
  end loop;

  if p_id is null or p_id = 0 then
    insert into public.wheels (group_id, name, every_days, starts_on, remind_hour, breaks_streak, created_by)
      values (p_group, p_name, p_every, p_starts, p_hour, p_breaks, auth.uid()) returning id into wid;
  else
    select * into existing from public.wheels where id = p_id;
    if not found or not public.is_member(existing.group_id) then raise exception 'no such wheel'; end if;
    -- Cycles are counted from the anchor, so moving it once people have spun would
    -- renumber history and strand results in cycles that no longer exist.
    if exists (select 1 from public.spins where wheel_id = p_id)
       and (existing.every_days <> p_every or existing.starts_on <> p_starts) then
      raise exception 'the schedule cannot change once people have started spinning';
    end if;
    update public.wheels set name = p_name, every_days = p_every, starts_on = p_starts,
      remind_hour = p_hour, breaks_streak = p_breaks where id = p_id;
    wid := p_id;
    delete from public.wheel_stages where wheel_id = wid;
  end if;

  insert into public.wheel_stages (wheel_id, seq, kind, label, segments)
  select wid, (ord - 1)::int, t.st->>'kind', coalesce(t.st->>'label', ''), t.st->'segments'
  from jsonb_array_elements(p_stages) with ordinality as t(st, ord);
  return wid;
end $$;

-- ---- the barrier
-- Spinning is a rule, not a suggestion, so it is enforced here rather than in the page.
-- The app checks first and opens the wheel, so this exception is the backstop for anyone
-- who goes around it.
create or replace function public.require_spin() returns trigger
language plpgsql security definer set search_path = public as $$
declare pending text;
begin
  select string_agg(name, ', ') into pending from public.unspun(new.group_id, new.user_id, new.day);
  if pending is not null then
    raise exception 'Spin % before posting to this group', pending using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists posts_require_spin on public.posts;
create trigger posts_require_spin before insert on public.posts
  for each row execute function public.require_spin();

-- ---- who can see and change what
alter table public.wheels enable row level security;
alter table public.wheel_stages enable row level security;
alter table public.spins enable row level security;
alter table public.wheel_days enable row level security;

drop policy if exists "members see wheels" on public.wheels;
drop policy if exists "members make wheels" on public.wheels;
drop policy if exists "members edit wheels" on public.wheels;
drop policy if exists "members delete wheels" on public.wheels;
create policy "members see wheels" on public.wheels for select using (public.is_member(group_id));
create policy "members make wheels" on public.wheels for insert with check (public.is_member(group_id));
create policy "members edit wheels" on public.wheels for update using (public.is_member(group_id));
create policy "members delete wheels" on public.wheels for delete using (public.is_member(group_id));

drop policy if exists "members see stages" on public.wheel_stages;
drop policy if exists "members write stages" on public.wheel_stages;
create policy "members see stages" on public.wheel_stages for select
  using (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)));
create policy "members write stages" on public.wheel_stages for all
  using (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)))
  with check (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)));

-- Everyone in the group sees everyone's result: that is the point of it.
-- Nobody can write one by hand, though — public.spin() is the only way in.
drop policy if exists "members see spins" on public.spins;
create policy "members see spins" on public.spins for select
  using (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)));

drop policy if exists "members see ticks" on public.wheel_days;
drop policy if exists "tick your own days" on public.wheel_days;
drop policy if exists "untick your own days" on public.wheel_days;
create policy "members see ticks" on public.wheel_days for select
  using (exists (select 1 from public.spins s join public.wheels w on w.id = s.wheel_id
                 where s.id = spin_id and public.is_member(w.group_id)));
create policy "tick your own days" on public.wheel_days for insert
  with check (exists (select 1 from public.spins s where s.id = spin_id and s.user_id = auth.uid()));
create policy "untick your own days" on public.wheel_days for delete
  using (exists (select 1 from public.spins s where s.id = spin_id and s.user_id = auth.uid()));

-- ============================================================
-- v7 (wheel reminders): tell everyone in the morning that today is spin day.
-- Safe to run on an existing project. Replace <HOOK_SECRET> as in v4.
-- ============================================================

-- Everything before this happened in response to something. A reminder has to happen at a
-- time instead, and "morning" is different for everyone, so the browser tells us where it
-- is. Nothing depends on it being right: an unset or unknown zone falls back to UTC.
alter table public.profiles add column if not exists tz text;

-- One row per reminder actually sent, so a retry, an overlapping run or a cron that fires
-- twice cannot wake someone twice for the same spin.
create table if not exists public.wheel_reminders (
  wheel_id bigint not null references public.wheels on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  cycle int not null,
  sent_at timestamptz default now(),
  primary key (wheel_id, user_id, cycle)
);
alter table public.wheel_reminders enable row level security;   -- service role only, no policies

-- Who to wake right now, claimed as it goes: the insert is what decides, so two callers
-- racing cannot both take the same person. Called once an hour; each person matches in
-- exactly one of those runs, the one where their own clock says remind_hour.
create or replace function public.wheel_due_now()
returns table (user_id uuid, wheel_name text, group_name text)
language sql security definer set search_path = public as $$
  with due as (
    select gm.user_id as uid, w.id as wid, w.name as wname, g.name as gname,
           -- the cycle is worked out from the person's own date, so someone far enough
           -- east that their morning is yesterday in UTC still gets the right one
           public.wheel_cycle(w, (now() at time zone coalesce(p.tz, 'UTC'))::date) as cyc
    from public.wheels w
    join public.groups g on g.id = w.group_id
    join public.group_members gm on gm.group_id = w.group_id
    join public.profiles p on p.id = gm.user_id
    where w.active
      and extract(hour from (now() at time zone coalesce(p.tz, 'UTC')))::int = w.remind_hour
      and (now() at time zone coalesce(p.tz, 'UTC'))::date >= w.starts_on
      -- today is the first day of a cycle: spin day
      and ((now() at time zone coalesce(p.tz, 'UTC'))::date - w.starts_on) % w.every_days = 0
      and not exists (
        select 1 from public.spins s
        where s.wheel_id = w.id and s.user_id = gm.user_id
          and s.cycle = public.wheel_cycle(w, (now() at time zone coalesce(p.tz, 'UTC'))::date))
  ), claimed as (
    insert into public.wheel_reminders (wheel_id, user_id, cycle)
    select wid, uid, cyc from due
    on conflict do nothing
    returning wheel_id, user_id
  )
  select d.uid, d.wname, d.gname from due d
  join claimed c on c.wheel_id = d.wid and c.user_id = d.uid;
$$;

-- pg_cron runs it every hour on the hour; the function itself works out whose morning it is.
create extension if not exists pg_cron;
select cron.unschedule('wheel-reminders') where exists (select 1 from cron.job where jobname = 'wheel-reminders');
select cron.schedule('wheel-reminders', '0 * * * *', $cron$
  select net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/wheelday',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', '<HOOK_SECRET>'),
    body    := '{}'::jsonb
  );
$cron$);

-- ============================================================
-- v8 (wheel ownership): only whoever made a wheel can change it. Everyone else in
-- the group can look at it. Safe to run on an existing project.
-- ============================================================

-- v6 let any member edit or delete any wheel, which was too loose once a wheel is
-- something the whole group is made to spin: one person could quietly rewrite the
-- challenges, or delete the wheel and everyone's results with it.
--
-- A wheel whose creator has left the group entirely (created_by went null when their
-- account went) is claimable by any member, so it cannot end up frozen with nobody
-- able to touch it.
drop policy if exists "members edit wheels" on public.wheels;
drop policy if exists "members delete wheels" on public.wheels;
drop policy if exists "members write stages" on public.wheel_stages;

create policy "the maker edits the wheel" on public.wheels for update
  using (public.is_member(group_id) and (created_by = auth.uid() or created_by is null))
  with check (public.is_member(group_id) and (created_by = auth.uid() or created_by is null));
create policy "the maker deletes the wheel" on public.wheels for delete
  using (public.is_member(group_id) and (created_by = auth.uid() or created_by is null));

-- Reading stays open to the group: "members see stages" from v6 is untouched, so
-- everyone can still see what is on a wheel they have to spin.
create policy "the maker writes stages" on public.wheel_stages for all
  using (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)
                 and (w.created_by = auth.uid() or w.created_by is null)))
  with check (exists (select 1 from public.wheels w where w.id = wheel_id and public.is_member(w.group_id)
                      and (w.created_by = auth.uid() or w.created_by is null)));

-- save_wheel runs as the definer and so goes around all of the above; it has to make
-- the same check itself. Otherwise editing through the app would still be open to
-- anyone in the group.
create or replace function public.save_wheel(
  p_id bigint, p_group bigint, p_name text, p_every int, p_starts date,
  p_hour int, p_breaks boolean, p_stages jsonb
) returns bigint
language plpgsql security definer set search_path = public as $$
declare wid bigint; st jsonb; seg jsonb; n int; existing public.wheels;
begin
  if not public.is_member(p_group) then raise exception 'not a member of that group'; end if;
  if p_every < 1 or p_every > 60 then raise exception 'a wheel has to be spun somewhere between every day and every 60 days'; end if;
  if jsonb_array_length(p_stages) < 1 then raise exception 'a wheel needs something on it'; end if;

  for st in select value from jsonb_array_elements(p_stages) loop
    n := jsonb_array_length(st->'segments');
    if n < 2 or n > 24 then raise exception 'each wheel needs between 2 and 24 slices, got %', n; end if;
    -- A day wheel can only ask for days the cycle actually contains.
    if st->>'kind' = 'days' then
      for seg in select value from jsonb_array_elements(st->'segments') loop
        if (seg #>> '{}') !~ '^[0-9]+$' or (seg #>> '{}')::int > p_every then
          raise exception 'a day wheel spun every % days cannot ask for %', p_every, seg #>> '{}';
        end if;
      end loop;
    end if;
  end loop;

  if p_id is null or p_id = 0 then
    insert into public.wheels (group_id, name, every_days, starts_on, remind_hour, breaks_streak, created_by)
      values (p_group, p_name, p_every, p_starts, p_hour, p_breaks, auth.uid()) returning id into wid;
  else
    select * into existing from public.wheels where id = p_id;
    if not found or not public.is_member(existing.group_id) then raise exception 'no such wheel'; end if;
    if existing.created_by is not null and existing.created_by <> auth.uid() then
      raise exception 'only whoever made this wheel can change it';
    end if;
    -- Cycles are counted from the anchor, so moving it once people have spun would
    -- renumber history and strand results in cycles that no longer exist.
    if exists (select 1 from public.spins where wheel_id = p_id)
       and (existing.every_days <> p_every or existing.starts_on <> p_starts) then
      raise exception 'the schedule cannot change once people have started spinning';
    end if;
    update public.wheels set name = p_name, every_days = p_every, starts_on = p_starts,
      remind_hour = p_hour, breaks_streak = p_breaks, created_by = coalesce(existing.created_by, auth.uid())
      where id = p_id;
    wid := p_id;
    delete from public.wheel_stages where wheel_id = wid;
  end if;

  insert into public.wheel_stages (wheel_id, seq, kind, label, segments)
  select wid, (ord - 1)::int, t.st->>'kind', coalesce(t.st->>'label', ''), t.st->'segments'
  from jsonb_array_elements(p_stages) with ordinality as t(st, ord);
  return wid;
end $$;

-- ============================================================
-- v9 (sitting out): skip one cycle of a wheel without leaving it.
-- Safe to run on an existing project.
-- ============================================================

-- Sitting out is the same shape as spinning — one decision per person per cycle — so it
-- lives on the same row rather than in a table of its own. That is what makes the rest
-- of this free: unspun() only asks whether a row exists, so the posting barrier lifts,
-- and wheel_due_now() stops chasing them, with neither needing to know about it.
alter table public.spins add column if not exists sat_out boolean not null default false;

-- You choose before you see the wheel, never after. Sitting out once a result exists
-- would be a way to spin, dislike the answer, and walk away from it — exactly what the
-- rest of this design is built to stop. So this is a no-op on a cycle already spun, and
-- returns whatever is already there.
create or replace function public.sit_out(p_wheel bigint, p_day date default null)
returns public.spins
language plpgsql security definer set search_path = public as $$
declare w public.wheels; d date; c int; out public.spins;
begin
  select * into w from public.wheels where id = p_wheel;
  if not found or not w.active then raise exception 'no such wheel'; end if;
  if not public.is_member(w.group_id) then raise exception 'not a member of that group'; end if;

  d := coalesce(p_day, current_date);
  if d > current_date + 1 or d < current_date - 1 then d := current_date; end if;
  if d < w.starts_on then raise exception 'that wheel has not started yet'; end if;
  c := public.wheel_cycle(w, d);

  insert into public.spins (wheel_id, user_id, cycle, results, days_required, sat_out)
  values (w.id, auth.uid(), c, '[]'::jsonb, 0, true)
  on conflict (wheel_id, user_id, cycle) do nothing;

  select * into out from public.spins where wheel_id = w.id and user_id = auth.uid() and cycle = c;
  return out;
end $$;

-- Changing your mind the other way is fine: taking on an obligation you had skipped costs
-- nobody anything. So a spin may overwrite a sit-out, and only a sit-out — the `where`
-- keeps a real result from ever being rolled a second time.
create or replace function public.spin(p_wheel bigint, p_day date default null)
returns public.spins
language plpgsql security definer set search_path = public as $$
declare
  w public.wheels;
  d date;
  c int;
  st public.wheel_stages;
  picked jsonb := '[]'::jsonb;
  value jsonb;
  idx int;
  req int := 1;
  out public.spins;
begin
  select * into w from public.wheels where id = p_wheel;
  if not found or not w.active then raise exception 'no such wheel'; end if;
  if not public.is_member(w.group_id) then raise exception 'not a member of that group'; end if;

  -- The caller's own calendar day, the way posts already work, but never more than a day
  -- away from the server's, so a wrong clock cannot spin a cycle that has not arrived.
  d := coalesce(p_day, current_date);
  if d > current_date + 1 or d < current_date - 1 then d := current_date; end if;
  if d < w.starts_on then raise exception 'that wheel has not started yet'; end if;
  c := public.wheel_cycle(w, d);

  for st in select * from public.wheel_stages where wheel_id = w.id order by seq loop
    idx := floor(random() * jsonb_array_length(st.segments))::int;
    value := st.segments -> idx;
    -- 'i' is which slice, so the wheel can be animated to the answer it already has.
    -- 'segs' is the slices as they were, so editing the wheel later cannot rewrite the
    -- picture of a spin somebody already did.
    picked := picked || jsonb_build_object('seq', st.seq, 'kind', st.kind, 'label', st.label,
                                           'value', value, 'i', idx, 'segs', st.segments);
    -- A day stage says how many days the challenge has to be done on. Never more days
    -- than the cycle is long, whatever someone typed onto the wheel.
    if st.kind = 'days' then req := least(greatest(coalesce((value #>> '{}')::int, 1), 0), w.every_days); end if;
  end loop;

  insert into public.spins (wheel_id, user_id, cycle, results, days_required, sat_out)
  values (w.id, auth.uid(), c, picked, req, false)
  on conflict (wheel_id, user_id, cycle) do update
    set results = excluded.results, days_required = excluded.days_required, sat_out = false
    where spins.sat_out;

  select * into out from public.spins where wheel_id = w.id and user_id = auth.uid() and cycle = c;
  return out;
end $$;

-- ============================================================
-- v10 (challenge on a post): tick your challenge as you post, and let the days
-- fill themselves. Safe to run on an existing project.
-- ============================================================

-- The challenge text is copied onto the post rather than looked up through the spin,
-- because you are allowed to do somebody else's instead of your own — and because a
-- wheel edited later must never rewrite what a post says it was.
alter table public.posts add column if not exists challenge text;

-- Which spin this counts towards: always your own for the cycle, even when the challenge
-- itself came from someone else.
alter table public.posts add column if not exists spin_id bigint references public.spins on delete set null;
create index if not exists posts_spin on public.posts (spin_id) where spin_id is not null;

-- A post may only be pinned to a spin that belongs to the person posting, or the days
-- could be filled against somebody else's obligation.
drop policy if exists "members post" on public.posts;
create policy "members post" on public.posts for insert with check (
  user_id = auth.uid() and public.is_member(group_id)
  and (spin_id is null or exists (select 1 from public.spins s where s.id = spin_id and s.user_id = auth.uid()))
);

-- public.wheel_days is left in place but no longer written to: a day now counts when the
-- posts marked with the challenge meet that day's quota on their own, rather than being
-- ticked by hand. The old rows are harmless history.

-- ============================================================
-- v11 (whose challenge): only your own counts, and swapping to someone else's is a
-- decision about the cycle rather than about one post. Safe to run on an existing project.
-- ============================================================

-- v10 let a post name any challenge in the group and still fill your days, so posting
-- knuckle pushups filled a decline quota. Only one challenge is yours at a time: whatever
-- you spun, or the one you took from someone else instead.
alter table public.spins add column if not exists challenge_override text;

-- Taking someone else's for the cycle. It must be one somebody on this wheel actually got
-- this cycle, or you could hand yourself anything you liked. Passing null goes back to
-- your own.
create or replace function public.use_challenge(p_spin bigint, p_text text)
returns public.spins
language plpgsql security definer set search_path = public as $$
declare sp public.spins; w public.wheels; out public.spins;
begin
  select * into sp from public.spins where id = p_spin;
  if not found then raise exception 'no such spin'; end if;
  if sp.user_id <> auth.uid() then raise exception 'that is not your spin'; end if;
  if sp.sat_out then raise exception 'you are sitting this one out'; end if;

  select * into w from public.wheels where id = sp.wheel_id;
  if not public.is_member(w.group_id) then raise exception 'not a member of that group'; end if;

  if p_text is not null and not exists (
    select 1 from public.spins s, jsonb_array_elements(s.results) r
    where s.wheel_id = sp.wheel_id and s.cycle = sp.cycle and not s.sat_out
      and r->>'kind' = 'challenge' and r->>'value' = p_text
  ) then
    raise exception 'nobody on this wheel got that challenge';
  end if;

  update public.spins set challenge_override = p_text where id = p_spin;
  select * into out from public.spins where id = p_spin;
  return out;
end $$;

-- ============================================================
-- v12 (the borrow slice): you can only take somebody else's challenge if that is what
-- the wheel gave you. Safe to run on an existing project.
-- ============================================================

-- A wheel can carry one slice that is not a challenge but an instruction: land on it and
-- you do somebody else's instead. v11 let anyone swap at will, which made every wheel
-- optional — you could always take the easiest thing anyone got.
create or replace function public.borrow_slice() returns text
language sql immutable as $$ select 'Someone else''s challenge' $$;

create or replace function public.use_challenge(p_spin bigint, p_text text)
returns public.spins
language plpgsql security definer set search_path = public as $$
declare sp public.spins; w public.wheels; own text; out public.spins;
begin
  select * into sp from public.spins where id = p_spin;
  if not found then raise exception 'no such spin'; end if;
  if sp.user_id <> auth.uid() then raise exception 'that is not your spin'; end if;
  if sp.sat_out then raise exception 'you are sitting this one out'; end if;

  select * into w from public.wheels where id = sp.wheel_id;
  if not public.is_member(w.group_id) then raise exception 'not a member of that group'; end if;

  -- Only the slice that says so lets you take someone else's.
  own := (select r->>'value' from jsonb_array_elements(sp.results) r where r->>'kind' = 'challenge' limit 1);
  if own is distinct from public.borrow_slice() then
    raise exception 'the wheel did not give you somebody else''s to do';
  end if;

  -- ...and only one that somebody on this wheel actually got this cycle, which is never
  -- the borrow slice itself: landing on it is an instruction, not a challenge.
  if p_text is not null and (p_text = public.borrow_slice() or not exists (
    select 1 from public.spins s, jsonb_array_elements(s.results) r
    where s.wheel_id = sp.wheel_id and s.cycle = sp.cycle and not s.sat_out and s.user_id <> auth.uid()
      and r->>'kind' = 'challenge' and r->>'value' = p_text
  )) then
    raise exception 'nobody else on this wheel got that challenge';
  end if;

  update public.spins set challenge_override = p_text where id = p_spin;
  select * into out from public.spins where id = p_spin;
  return out;
end $$;

-- ============================================================
-- v13 (rest days and pictures): safe to run on an existing project.
-- ============================================================

-- The days of the week a group's quota is actually expected on: 0 is Sunday, 6 is
-- Saturday. Every group that already exists gets all seven, which is what it has always
-- meant. A day not in here is a rest day: nothing is owed on it, and skipping it leaves a
-- streak where it was rather than ending it.
alter table public.groups add column if not exists active_days smallint[] not null default '{0,1,2,3,4,5,6}';
alter table public.groups drop constraint if exists groups_active_days_sane;
-- coalesce, because array_length of an empty array is null rather than 0, and a check
-- that evaluates to null passes: a group expecting nothing on any day would slip through.
alter table public.groups add constraint groups_active_days_sane check (
  coalesce(array_length(active_days, 1), 0) between 1 and 7
  and active_days <@ array[0,1,2,3,4,5,6]::smallint[]
);

-- Proof can be a picture as well as a clip. Which one a post is, is read off the file
-- name, so nothing new is stored and every post already in here is still a clip.
update storage.buckets set allowed_mime_types = array['video/*', 'image/*'] where id = 'proof';

-- ============================================================
-- v14 (likes, and telling people things happened): safe to run on an existing project.
-- Deploy the notify function BEFORE running this — the new triggers call it with a kind
-- it has to understand, and the old one would read an invite as if it were a post.
-- ============================================================

-- One row per person per post. The primary key is the whole point: liking twice is the
-- same as liking once, and there is nothing to reconcile.
create table if not exists public.likes (
  post_id bigint not null references public.posts on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz default now(),
  primary key (post_id, user_id)
);
create index if not exists likes_post on public.likes (post_id);
alter table public.likes enable row level security;

drop policy if exists "members see likes" on public.likes;
drop policy if exists "members like" on public.likes;
drop policy if exists "take back your own like" on public.likes;
-- The same rule as the post itself: if you cannot see it, you cannot like it or know who did.
create policy "members see likes" on public.likes for select
  using (public.is_member((select group_id from public.posts where id = post_id)));
create policy "members like" on public.likes for insert
  with check (user_id = auth.uid() and public.is_member((select group_id from public.posts where id = post_id)));
create policy "take back your own like" on public.likes for delete using (user_id = auth.uid());

-- One hook for every kind of thing worth telling somebody about. The kind is passed as a
-- trigger argument rather than guessed at the other end, so a row that happens to carry a
-- group_id is never mistaken for a post.
create or replace function public.notify_hook() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', '<HOOK_SECRET>'),
    body    := jsonb_build_object('kind', TG_ARGV[0], 'record', to_jsonb(new))
  );
  return new;
end $$;

drop trigger if exists posts_notify on public.posts;
create trigger posts_notify after insert on public.posts
  for each row execute function public.notify_hook('post');

drop trigger if exists invites_notify on public.invites;
create trigger invites_notify after insert on public.invites
  for each row execute function public.notify_hook('invite');

drop trigger if exists comments_notify on public.comments;
create trigger comments_notify after insert on public.comments
  for each row execute function public.notify_hook('comment');

drop trigger if exists likes_notify on public.likes;
create trigger likes_notify after insert on public.likes
  for each row execute function public.notify_hook('like');

-- ============================================================
-- v15 (reactions): safe to run on an existing project. Deploy the notify function first,
-- as with v14 — this adds another kind for it to understand.
-- ============================================================

-- One row per person per emoji per post: you can put more than one on a post, but not the
-- same one twice, and taking it back is deleting the row you left.
create table if not exists public.reactions (
  post_id bigint not null references public.posts on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 8),
  created_at timestamptz default now(),
  primary key (post_id, user_id, emoji)
);
create index if not exists reactions_post on public.reactions (post_id);
alter table public.reactions enable row level security;

drop policy if exists "members see reactions" on public.reactions;
drop policy if exists "members react" on public.reactions;
drop policy if exists "take back your own reaction" on public.reactions;
-- Governed by the post, exactly as likes and comments are.
create policy "members see reactions" on public.reactions for select
  using (public.is_member((select group_id from public.posts where id = post_id)));
create policy "members react" on public.reactions for insert
  with check (user_id = auth.uid() and public.is_member((select group_id from public.posts where id = post_id)));
create policy "take back your own reaction" on public.reactions for delete using (user_id = auth.uid());

drop trigger if exists reactions_notify on public.reactions;
create trigger reactions_notify after insert on public.reactions
  for each row execute function public.notify_hook('reaction');

-- ============================================================
-- v16 (the hook secret lives outside the function): safe, and worth running.
--
-- Every block above that creates notify_hook() carries '<HOOK_SECRET>' as a literal
-- placeholder. Paste one of them in again without substituting it — which is exactly what
-- happens when a later feature block gets run — and the trigger starts sending the string
-- '<HOOK_SECRET>' as the secret. The edge function answers 403, pg_net drops the answer on
-- the floor, and every notification in the app stops with nothing anywhere saying why.
--
-- So the secret stops living in the function body and moves into a row. Running this block
-- again cannot touch that row: the value is written by one statement, on its own, once.
--
--   insert into private.config (key, value) values ('hook_secret', 'the-real-secret')
--     on conflict (key) do update set value = excluded.value;
--
-- It has to match the HOOK_SECRET set on the edge functions, which is project-wide and so
-- covers both notify and wheelday. To check what is stored:
--
--   select left(value, 6) || '…' as hook_secret from private.config where key = 'hook_secret';
--
-- A database setting would have been tidier, but ALTER DATABASE ... SET on a custom
-- parameter needs superuser, and Supabase does not hand that out. Vault would work too;
-- this is a table because it depends on nothing that can change under it.
-- ============================================================

-- Nothing is granted on a new schema, so only the owner reaches it — and PostgREST only
-- serves the schemas it is told to, which are public and graphql_public. This is neither.
create schema if not exists private;

create table if not exists private.config (
  key text primary key,
  value text not null
);

create or replace function public.notify_hook() returns trigger
language plpgsql security definer set search_path = public as $$
declare secret text := coalesce((select value from private.config where key = 'hook_secret'), '');
begin
  -- A missing secret is worth saying out loud. It goes to the Postgres log rather than
  -- nowhere, which is the whole problem this block exists to fix.
  if secret = '' then
    raise warning 'notify_hook: no hook_secret in private.config, so % notifications are not being sent', TG_ARGV[0];
    return new;
  end if;
  perform net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', secret),
    body    := jsonb_build_object('kind', TG_ARGV[0], 'record', to_jsonb(new))
  );
  return new;
end $$;

-- pg_cron runs it every hour on the hour; the hourly wheel reminder carried the same
-- placeholder, so it reads the same row now.
select cron.unschedule('wheel-reminders') where exists (select 1 from cron.job where jobname = 'wheel-reminders');
select cron.schedule('wheel-reminders', '0 * * * *', $cron$
  select net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/wheelday',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-hook-secret', (select value from private.config where key = 'hook_secret')),
    body    := '{}'::jsonb
  ) where exists (select 1 from private.config where key = 'hook_secret' and value <> '');
$cron$);

-- ============================================================
-- v17 (stories): safe to run on an existing project.
--
-- A story is a photo, a clip of up to ten seconds, or a card of text, and it is gone after
-- a day. Two things make that true: nothing older than 24 hours is readable in the first
-- place, so expiry does not wait on a job, and an hourly job then clears the rows and the
-- files so the bucket does not grow forever.
-- ============================================================

-- Who is allowed to see you at all: anyone you share a group with, anyone you are friends
-- with, and yourself. Stories are the first thing in the app to use both rules at once.
create or replace function public.can_see_user(other uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select other = auth.uid()
      or exists (select 1 from public.group_members a
                  join public.group_members b on a.group_id = b.group_id
                 where a.user_id = auth.uid() and b.user_id = other)
      or exists (select 1 from public.friendships f
                 where (f.a = auth.uid() and f.b = other)
                    or (f.b = auth.uid() and f.a = other));
$$;

create table if not exists public.stories (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles on delete cascade,
  kind text not null check (kind in ('photo', 'video', 'text')),
  media_path text,
  body text check (body is null or char_length(body) <= 280),
  -- Whatever the editor was set to: colours, the typeface, where the words sit, an emoji.
  -- Kept as one column because it is the story's own look and nothing else reads it.
  style jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  -- A card of text has no file; a photo or a clip has nothing to show without one.
  constraint story_has_what_it_needs check ((kind = 'text') = (media_path is null))
);
create index if not exists stories_fresh on public.stories (created_at desc);
alter table public.stories enable row level security;

drop policy if exists "see stories from people you know" on public.stories;
drop policy if exists "post your own stories" on public.stories;
drop policy if exists "take down your own story" on public.stories;
-- The day is in the policy, not just in the query: an old story is not readable at all,
-- however it is asked for.
create policy "see stories from people you know" on public.stories for select
  using (public.can_see_user(user_id) and created_at > now() - interval '24 hours');
create policy "post your own stories" on public.stories for insert
  with check (user_id = auth.uid());
create policy "take down your own story" on public.stories for delete
  using (user_id = auth.uid());

-- What you have already seen, which is the whole difference between a ring that is lit and
-- one that is not. Only your own rows are yours to read: who watched is not on offer here.
create table if not exists public.story_views (
  story_id bigint not null references public.stories on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  seen_at timestamptz not null default now(),
  primary key (story_id, user_id)
);
alter table public.story_views enable row level security;

drop policy if exists "your own views" on public.story_views;
drop policy if exists "mark what you have seen" on public.story_views;
create policy "your own views" on public.story_views for select using (user_id = auth.uid());
create policy "mark what you have seen" on public.story_views for insert
  with check (user_id = auth.uid());

-- 25 MB is far more than ten seconds of video needs, and small enough that nothing silly
-- gets through. Private, like proof: everything is served by signed URL.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('stories', 'stories', false, 26214400,
          array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm'])
  on conflict (id) do update
    set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "watch stories you can see" on storage.objects;
drop policy if exists "upload your own story" on storage.objects;
drop policy if exists "delete your own story file" on storage.objects;
-- Read through the story rather than the path: the row already says who it belongs to and
-- whether it has expired, so the file answers exactly when the story does.
create policy "watch stories you can see" on storage.objects for select
  using (bucket_id = 'stories' and exists (
    select 1 from public.stories s where s.media_path = name and public.can_see_user(s.user_id)
      and s.created_at > now() - interval '24 hours'));
create policy "upload your own story" on storage.objects for insert
  with check (bucket_id = 'stories' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "delete your own story file" on storage.objects for delete
  using (bucket_id = 'stories' and (storage.foldername(name))[1] = auth.uid()::text);

-- pg_cron runs it every hour, a few minutes past, to clear what has expired. The rows go
-- first so nothing is left pointing at a file that has gone.
select cron.unschedule('stories-expire') where exists (select 1 from cron.job where jobname = 'stories-expire');
select cron.schedule('stories-expire', '7 * * * *', $cron$
  delete from public.stories where created_at < now() - interval '24 hours';
  delete from storage.objects where bucket_id = 'stories' and created_at < now() - interval '25 hours';
$cron$);

-- ============================================================
-- v18 (seen by): safe to run on an existing project.
--
-- Who watched your story is yours to know, and nobody else's. The rows were always
-- written; this is only the other half of the read. Nothing else changes.
-- ============================================================
drop policy if exists "your own views" on public.story_views;
create policy "your own views" on public.story_views for select
  using (user_id = auth.uid()
      or exists (select 1 from public.stories s where s.id = story_id and s.user_id = auth.uid()));

-- ============================================================
-- v19 (story likes and reactions): safe to run on an existing project. Deploy the notify
-- function first, as with v14 and v15 — this adds two more kinds for it to understand.
--
-- A story can be answered the same two ways a post can: one heart, and as many emoji as
-- you like. Both are governed by the story, so both expire with it: a like on a story
-- nobody can read any more is not readable either.
-- ============================================================

create table if not exists public.story_likes (
  story_id bigint not null references public.stories on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (story_id, user_id)
);
create index if not exists story_likes_story on public.story_likes (story_id);
alter table public.story_likes enable row level security;

-- One row per person per emoji, exactly as reactions on a post are.
create table if not exists public.story_reactions (
  story_id bigint not null references public.stories on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 8),
  created_at timestamptz not null default now(),
  primary key (story_id, user_id, emoji)
);
create index if not exists story_reactions_story on public.story_reactions (story_id);
alter table public.story_reactions enable row level security;

-- Readable exactly when the story is: the same two rules and the same day, read off the
-- story rather than repeated here, so there is one answer to who can see what.
create or replace function public.can_see_story(sid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.stories s
                  where s.id = sid and public.can_see_user(s.user_id)
                    and s.created_at > now() - interval '24 hours');
$$;

drop policy if exists "see story likes" on public.story_likes;
drop policy if exists "like a story you can see" on public.story_likes;
drop policy if exists "take back your own story like" on public.story_likes;
create policy "see story likes" on public.story_likes for select using (public.can_see_story(story_id));
create policy "like a story you can see" on public.story_likes for insert
  with check (user_id = auth.uid() and public.can_see_story(story_id));
create policy "take back your own story like" on public.story_likes for delete using (user_id = auth.uid());

drop policy if exists "see story reactions" on public.story_reactions;
drop policy if exists "react to a story you can see" on public.story_reactions;
drop policy if exists "take back your own story reaction" on public.story_reactions;
create policy "see story reactions" on public.story_reactions for select using (public.can_see_story(story_id));
create policy "react to a story you can see" on public.story_reactions for insert
  with check (user_id = auth.uid() and public.can_see_story(story_id));
create policy "take back your own story reaction" on public.story_reactions for delete using (user_id = auth.uid());

drop trigger if exists story_likes_notify on public.story_likes;
create trigger story_likes_notify after insert on public.story_likes
  for each row execute function public.notify_hook('story_like');

drop trigger if exists story_reactions_notify on public.story_reactions;
create trigger story_reactions_notify after insert on public.story_reactions
  for each row execute function public.notify_hook('story_reaction');

-- ============================================================
-- v20 (editing a story you posted): safe to run on an existing project.
--
-- Wording and colours are the only things an edit can change. Which story it is, whose it
-- is, what file it points at and when it was posted are all fixed — an edit that could
-- move the file would be a way to point a story at somebody else's, and one that could
-- move the clock would be a way to make a story that never expires.
-- ============================================================
create or replace function public.story_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id    := old.user_id;
  new.kind       := old.kind;
  new.media_path := old.media_path;
  new.created_at := old.created_at;
  return new;
end $$;

drop trigger if exists stories_edit_guard on public.stories;
create trigger stories_edit_guard before update on public.stories
  for each row execute function public.story_edit_guard();

drop policy if exists "reword your own story" on public.stories;
-- The same day limit as reading one: a story nobody can see any more is not one to edit.
create policy "reword your own story" on public.stories for update
  using (user_id = auth.uid() and created_at > now() - interval '24 hours')
  with check (user_id = auth.uid());

-- ============================================================
-- v21 (badges): safe to run on an existing project.
--
-- A badge is an award, not a reading of the current state: it is kept once it has been
-- earned, whatever happens to the run afterwards, and reaching the same number again does
-- not produce a second one. That is the whole reason it is a row rather than something
-- worked out from the posts each time — a post deleted years later must not take a crown
-- with it, and two people looking at the same profile must see the same badges.
--
-- Only the long runs. The list is the same one the app already celebrates with confetti,
-- so the moment that is worth stopping the app for is the moment that leaves a mark.
-- ============================================================
create table if not exists public.badges (
  user_id uuid not null references public.profiles on delete cascade,
  streak int not null check (streak in (25, 50, 100, 150, 250, 365, 500, 1000)),
  earned_at timestamptz not null default now(),
  primary key (user_id, streak)
);
alter table public.badges enable row level security;

drop policy if exists "see badges of people you know" on public.badges;
drop policy if exists "claim your own badge" on public.badges;
-- The same two rules stories use: anyone you share a group with, anyone you are friends
-- with, and yourself.
create policy "see badges of people you know" on public.badges for select
  using (public.can_see_user(user_id));
create policy "claim your own badge" on public.badges for insert with check (user_id = auth.uid());
-- No update and no delete on purpose. An award is not something to take back, and a badge
-- that could be deleted is a badge that could be re-earned.

-- ============================================================
-- v22 (a profile worth visiting): safe to run on an existing project.
--
-- Three things. A bio. Which of your groups you are willing to have on show. And, per
-- post, whether it belongs on your profile as well as in the group — group only by
-- default, because that is what the app was for first and nobody has ticked anything yet.
--
-- The column is on_profile rather than public: `public` is the schema every one of these
-- tables lives in, and a policy that reads `public = true` is a policy nobody can skim.
-- ============================================================
alter table public.profiles add column if not exists bio text;
alter table public.profiles drop constraint if exists profiles_bio_len;
alter table public.profiles add constraint profiles_bio_len
  check (bio is null or char_length(bio) <= 160);
-- Empty means show none. A group you have left stops being shown because the id stops
-- matching anything you are a member of, which is checked when it is drawn rather than
-- tidied up here.
alter table public.profiles add column if not exists shown_groups bigint[] not null default '{}';

alter table public.posts add column if not exists on_profile boolean not null default false;
create index if not exists posts_on_profile on public.posts (user_id, created_at desc) where on_profile;

-- A post is readable by the group it was posted to, exactly as before. A post its author
-- put on their profile is also readable by anyone who can see them — the same two rules
-- stories use, so a profile reaches your groups and your friends and stops there. The app
-- has no way to find strangers and this is not the place to grow one.
drop policy if exists "members see posts" on public.posts;
create policy "members see posts" on public.posts for select
  using (public.is_member(group_id) or (on_profile and public.can_see_user(user_id)));

-- Putting a post on your profile, or taking it off again, is an edit of your own row. No
-- update policy existed because nothing was editable before.
drop policy if exists "edit your own post" on public.posts;
create policy "edit your own post" on public.posts for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create or replace function public.post_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Only the profile flag is yours to change after the fact. The numbers, the day, the
  -- group and the file are what the group saw.
  new.id := old.id; new.user_id := old.user_id; new.group_id := old.group_id;
  new.metric := old.metric; new.amount := old.amount; new.day := old.day;
  new.caption := old.caption; new.video_path := old.video_path; new.created_at := old.created_at;
  new.challenge := old.challenge; new.spin_id := old.spin_id;
  return new;
end $$;

drop trigger if exists posts_edit_guard on public.posts;
create trigger posts_edit_guard before update on public.posts
  for each row execute function public.post_edit_guard();

-- ============================================================
-- v23 (liking a comment): safe to run on an existing project. Deploy the notify function
-- first, as with every kind before it — this adds one more for it to understand.
--
-- Governed by the comment, which is governed by the post, which is governed by the group.
-- Nothing here decides who can see what; it asks the post.
-- ============================================================
create table if not exists public.comment_likes (
  comment_id bigint not null references public.comments on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (comment_id, user_id)
);
create index if not exists comment_likes_comment on public.comment_likes (comment_id);
alter table public.comment_likes enable row level security;

create or replace function public.can_see_comment(cid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.comments c join public.posts p on p.id = c.post_id
                  where c.id = cid and public.is_member(p.group_id));
$$;

drop policy if exists "see comment likes" on public.comment_likes;
drop policy if exists "like a comment you can see" on public.comment_likes;
drop policy if exists "take back your own comment like" on public.comment_likes;
create policy "see comment likes" on public.comment_likes for select using (public.can_see_comment(comment_id));
create policy "like a comment you can see" on public.comment_likes for insert
  with check (user_id = auth.uid() and public.can_see_comment(comment_id));
create policy "take back your own comment like" on public.comment_likes for delete using (user_id = auth.uid());

drop trigger if exists comment_likes_notify on public.comment_likes;
create trigger comment_likes_notify after insert on public.comment_likes
  for each row execute function public.notify_hook('comment_like');

-- ============================================================
-- v25 (agreeing to the documents): safe to run on an existing project.
--
-- The privacy policy, the note on cookies and storage, and the community guidelines are
-- shown at signup and have to be ticked. This is where that tick is written down, with the
-- wording it was ticked against, so it is always possible to say what somebody agreed to
-- rather than only that they agreed to something.
--
-- Everyone who signed up before this ran has null here, and the app puts the accept screen
-- in front of them on their next open. Until this block is run the columns do not exist at
-- all, and the app treats that as nobody being held to anything — a document that cannot
-- be accepted must not lock people out of their own accounts.
--
-- No policy is needed: the existing "edit own profile" policy already lets you write your
-- own row and nothing else, and the column is public the same way a username is.
-- ============================================================
alter table public.profiles add column if not exists terms_accepted_at timestamptz;
alter table public.profiles add column if not exists terms_version text;

-- ============================================================
-- v26 (your own profile holds everything you posted): safe to run on an existing project.
--
-- Your profile is where you go to find your own work, so it shows every post you ever made
-- whether or not you put it on show. Other people still see only what you marked, which is
-- what the on_profile half of this policy has always said.
--
-- Without this line the app can still ask for them and get nothing back: a post in a group
-- you have since left is yours, but is_member() is false and on_profile may be false too,
-- so the row is invisible to the person who made it. Reading your own rows is the least a
-- policy can allow, and nothing else here changes.
-- ============================================================
drop policy if exists "members see posts" on public.posts;
create policy "members see posts" on public.posts for select
  using (user_id = auth.uid() or public.is_member(group_id) or (on_profile and public.can_see_user(user_id)));

-- ============================================================
-- v27 (questioning somebody's proof): safe to run on an existing project.
--
-- A flag is one person saying a post does not meet the challenge, and the group deciding.
-- It is deliberately not a report to a moderator: there is no moderator, and the people who
-- know whether twenty pushups were twenty pushups are the people in the group.
--
-- Three rules are in here rather than in the app, because all three are the kind that stop
-- being true the moment somebody writes their own request:
--
--   * You cannot flag your own post, and you cannot vote on a flag against it.
--   * One flag per post, ever. A post the group already stood behind is not re-litigated.
--   * When it closes is the database's, not the browser's. It is three hours before the
--     flagged person's own midnight, wherever in the world they are, worked out from
--     profiles.tz — the same column the spin-day reminder runs on. A flag raised after that
--     hour has already passed gets half an hour instead, so a late one still decides today
--     rather than expiring on the spot or running past the day it is about.
--
-- Nothing here writes to posts. Whether an upheld flag has taken a post out of its day is
-- read off the flag, by the app, from rows it already loads — a column on posts would have
-- to be written by something, and the only things allowed to write a post are its author
-- and post_edit_guard(), which exists precisely to stop a post changing after the group
-- saw it. So the post is left exactly as it was and the flag carries the verdict.
-- ============================================================
create table if not exists public.flags (
  id bigint generated always as identity primary key,
  -- One per post, ever: unique rather than an index, so a second one is refused by the
  -- database rather than by remembering to check.
  post_id bigint not null unique references public.posts on delete cascade,
  by_user uuid not null references public.profiles on delete cascade,
  reason text not null check (char_length(btrim(reason)) between 1 and 300),
  created_at timestamptz not null default now(),
  closes_at timestamptz not null default now(),
  outcome text check (outcome in ('upheld', 'dismissed')),
  closed_at timestamptz
);
create index if not exists flags_open on public.flags (closes_at) where outcome is null;
alter table public.flags enable row level security;

create table if not exists public.flag_votes (
  flag_id bigint not null references public.flags on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  -- true agrees with the flag: this needs redoing.
  agree boolean not null,
  created_at timestamptz not null default now(),
  primary key (flag_id, user_id)   -- one vote each, by the key rather than by checking
);
alter table public.flag_votes enable row level security;

-- Which group a flag belongs to, and whose post it is. Both are one join away and every
-- policy below wants one of them, so they are functions rather than a subquery written out
-- five times slightly differently.
create or replace function public.flag_group(fid bigint) returns bigint
language sql stable security definer set search_path = public as $$
  select p.group_id from public.flags f join public.posts p on p.id = f.post_id where f.id = fid;
$$;
create or replace function public.flag_owner(fid bigint) returns uuid
language sql stable security definer set search_path = public as $$
  select p.user_id from public.flags f join public.posts p on p.id = f.post_id where f.id = fid;
$$;

drop policy if exists "see flags in your groups" on public.flags;
drop policy if exists "question a post you can see" on public.flags;
create policy "see flags in your groups" on public.flags for select
  using (public.is_member((select group_id from public.posts where id = post_id)));
create policy "question a post you can see" on public.flags for insert
  with check (by_user = auth.uid()
    and public.is_member((select group_id from public.posts where id = post_id))
    and auth.uid() <> (select user_id from public.posts where id = post_id));
-- No update and no delete: a flag is a thing that happened. Only close_due_flags() below
-- writes an outcome, and it runs as the owner rather than as whoever called it.

-- When it closes, and who it says raised it, are settled here rather than sent up by the
-- browser — a closes_at the client picks is a clock the client can move.
create or replace function public.flag_open_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare zone text; nine timestamptz;
begin
  select coalesce(nullif(pr.tz, ''), 'UTC') into zone
    from public.posts p join public.profiles pr on pr.id = p.user_id where p.id = new.post_id;
  -- An unrecognised zone is not worth failing a flag over; UTC is what the reminder falls
  -- back to as well.
  begin
    nine := ((now() at time zone zone)::date + time '21:00') at time zone zone;
  exception when others then
    nine := ((now() at time zone 'UTC')::date + time '21:00') at time zone 'UTC';
  end;
  new.by_user := auth.uid();
  new.created_at := now();
  new.outcome := null; new.closed_at := null;
  -- Three hours before their midnight, or half an hour, whichever is later.
  new.closes_at := greatest(nine, now() + interval '30 minutes');
  return new;
end $$;
drop trigger if exists flags_open_guard on public.flags;
create trigger flags_open_guard before insert on public.flags
  for each row execute function public.flag_open_guard();

-- Raising one is a vote. Without this a flag opens with nobody on it, and "everybody has
-- voted" could never be reached in a group of two.
create or replace function public.flag_seed_vote() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.flag_votes (flag_id, user_id, agree) values (new.id, new.by_user, true)
    on conflict do nothing;
  return new;
end $$;
drop trigger if exists flags_seed_vote on public.flags;
create trigger flags_seed_vote after insert on public.flags
  for each row execute function public.flag_seed_vote();

drop policy if exists "see votes on a flag you can see" on public.flag_votes;
drop policy if exists "vote once on an open flag" on public.flag_votes;
drop policy if exists "change your mind while it is open" on public.flag_votes;
create policy "see votes on a flag you can see" on public.flag_votes for select
  using (public.is_member(public.flag_group(flag_id)));
create policy "vote once on an open flag" on public.flag_votes for insert
  with check (user_id = auth.uid()
    and public.is_member(public.flag_group(flag_id))
    and auth.uid() <> public.flag_owner(flag_id)
    and exists (select 1 from public.flags f where f.id = flag_id and f.outcome is null and f.closes_at > now()));
-- One vote each is the primary key's job. Changing your mind before it closes is not a
-- second vote, and a mis-tap that can never be undone is not a decision anybody wants to
-- live with for the rest of the day.
create policy "change your mind while it is open" on public.flag_votes for update
  using (user_id = auth.uid()
    and exists (select 1 from public.flags f where f.id = flag_id and f.outcome is null and f.closes_at > now()))
  with check (user_id = auth.uid());

-- Every flag whose time is up, or that everybody eligible has already voted on. Runs as the
-- owner, so it can write an outcome no policy above allows anybody else to write, and it
-- decides by the same rule however it was reached: from the app on a load, or from cron.
--
-- More agreeing than not is upheld; anything else, a tie included, is dismissed. A tie is
-- deliberately not a coin toss — the post stands, and the day it counted towards stays
-- counted, exactly as if the flag had never been raised.
create or replace function public.close_due_flags() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer := 0;
begin
  with t as (
    select f.id, f.closes_at,
           coalesce(sum(case when v.agree then 1 else 0 end), 0) as yes,
           coalesce(sum(case when v.agree then 0 else 1 end), 0) as no,
           count(v.*) as cast_,
           -- Everyone in the group except whoever is being flagged.
           greatest(0, (select count(*) from public.group_members gm where gm.group_id = p.group_id) - 1) as eligible
      from public.flags f
      join public.posts p on p.id = f.post_id
      left join public.flag_votes v on v.flag_id = f.id
     where f.outcome is null
     group by f.id, f.closes_at, p.group_id
  ), due as (
    select * from t where closes_at <= now() or (eligible > 0 and cast_ >= eligible)
  )
  update public.flags f
     set outcome = case when d.yes > d.no then 'upheld' else 'dismissed' end,
         closed_at = now()
    from due d where d.id = f.id;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.close_due_flags() from public;
grant execute on function public.close_due_flags() to authenticated;

-- The group hears when one is raised, and again when it is decided. The second one fires
-- off the update close_due_flags() makes, so a result reaches people whether the app was
-- open when the clock ran out or not.
drop trigger if exists flags_notify on public.flags;
create trigger flags_notify after insert on public.flags
  for each row execute function public.notify_hook('flag');
drop trigger if exists flags_closed_notify on public.flags;
create trigger flags_closed_notify after update of outcome on public.flags
  for each row when (old.outcome is null and new.outcome is not null)
  execute function public.notify_hook('flag_closed');

-- Ten minutes rather than the hour the wheel reminder runs on: a flag closes at whatever
-- minute its half hour lands on, and a result that arrives fifty minutes late is a result
-- that arrives after the person could have done anything about it.
select cron.unschedule('close-flags') where exists (select 1 from cron.job where jobname = 'close-flags');
select cron.schedule('close-flags', '*/10 * * * *', $cron$ select public.close_due_flags(); $cron$);

-- ============================================================
-- v28 (talking to each other): safe to run on an existing project.
--
-- Two kinds of chat and one table, because a message is a message. A group's chat is the
-- group — every group has one the moment it exists, with nothing to create and nothing to
-- join, and anyone who joins later can read all of it, the way a channel works. A private
-- one is a pair of friends.
--
-- The pair is stored sorted, which is exactly what friendships already does, so "is there
-- a chat between these two" and "are these two friends" are the same shape of question and
-- the same index answers both. A row is one or the other, never both and never neither,
-- and that is a constraint rather than a convention.
--
-- Text only. Proof is what the video budget is for, and a chat that can carry clips is a
-- 1 GB bucket with a hole in it.
-- ============================================================
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  group_id bigint references public.groups on delete cascade,
  -- The pair, sorted, the way friendships is stored.
  a uuid references public.profiles on delete cascade,
  b uuid references public.profiles on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now(),
  -- A group message or a private one. Never both, never neither.
  constraint message_is_one_kind check ((group_id is not null) <> (a is not null)),
  constraint message_pair_whole check ((a is null) = (b is null)),
  constraint message_pair_sorted check (a is null or a < b)
);
create index if not exists messages_group on public.messages (group_id, created_at desc) where group_id is not null;
create index if not exists messages_pair on public.messages (a, b, created_at desc) where a is not null;
alter table public.messages enable row level security;

-- Are these two friends? friendships already stores the pair sorted, so this is the same
-- question the rest of the app asks, asked once.
create or replace function public.are_friends(x uuid, y uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.friendships f
                  where f.a = least(x, y) and f.b = greatest(x, y));
$$;

drop policy if exists "read the chats you are in" on public.messages;
drop policy if exists "say something where you can read" on public.messages;
create policy "read the chats you are in" on public.messages for select
  using ((group_id is not null and public.is_member(group_id))
      or (a is not null and auth.uid() in (a, b)));
-- Writing needs one thing more than reading: a private chat is between friends. Somebody
-- who can see you is not somebody who can message you.
create policy "say something where you can read" on public.messages for insert
  with check (user_id = auth.uid()
    and ((group_id is not null and public.is_member(group_id))
      or (a is not null and auth.uid() in (a, b) and public.are_friends(a, b))));
-- Taking back your own. No update: an edited message in a group nobody was told about is
-- a different conversation from the one people read.
drop policy if exists "take back your own message" on public.messages;
create policy "take back your own message" on public.messages for delete using (user_id = auth.uid());

-- Reacting to one, the same shape as reacting to a post.
create table if not exists public.message_reactions (
  message_id bigint not null references public.messages on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 8),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);
create index if not exists message_reactions_message on public.message_reactions (message_id);
alter table public.message_reactions enable row level security;

create or replace function public.can_see_message(mid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.messages m where m.id = mid
    and ((m.group_id is not null and public.is_member(m.group_id))
      or (m.a is not null and auth.uid() in (m.a, m.b))));
$$;

drop policy if exists "see reactions where you can read" on public.message_reactions;
drop policy if exists "react where you can read" on public.message_reactions;
drop policy if exists "take back your own reaction" on public.message_reactions;
create policy "see reactions where you can read" on public.message_reactions for select
  using (public.can_see_message(message_id));
create policy "react where you can read" on public.message_reactions for insert
  with check (user_id = auth.uid() and public.can_see_message(message_id));
create policy "take back your own reaction" on public.message_reactions for delete
  using (user_id = auth.uid());

-- How far down each chat you have read. One row per person per chat, keyed by a short
-- string — 'g:12' for a group, 'u:<the other person>' for a private one — rather than by a
-- pair of nullable columns that no primary key can cover properly. Nobody reads anybody
-- else's: what you have read is not news to the person who sent it.
create table if not exists public.chat_reads (
  user_id uuid not null references public.profiles on delete cascade,
  chat text not null check (chat ~ '^(g:[0-9]+|u:[0-9a-f-]{36})$'),
  seen_at timestamptz not null default now(),
  primary key (user_id, chat)
);
alter table public.chat_reads enable row level security;
drop policy if exists "your own read marks" on public.chat_reads;
create policy "your own read marks" on public.chat_reads for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Everyone in the conversation hears about it, except whoever said it.
drop trigger if exists messages_notify on public.messages;
create trigger messages_notify after insert on public.messages
  for each row execute function public.notify_hook('message');
drop trigger if exists message_reactions_notify on public.message_reactions;
create trigger message_reactions_notify after insert on public.message_reactions
  for each row execute function public.notify_hook('message_reaction');

-- ============================================================
-- v29 (what is happening while you are looking, and what to say at the end of the day):
-- safe to run on an existing project.
--
-- Three things, none of which the app needs in order to work.
--
--   * The tables realtime is allowed to broadcast. Adding a table to the publication is
--     what lets the app hear about a row the moment it lands, instead of on the next
--     refetch. Row level security still decides who hears what — a publication grants
--     nothing that a policy does not already allow.
--   * Somebody saying yes. A friend request accepted and a group invite accepted both end
--     as a row, and until now the person who sent the invitation heard nothing at all.
--   * The end of the day, for somebody who has not finished. The only other thing in the
--     app that happens at a time rather than because somebody did something is the spin-day
--     reminder, and this rides the same hourly cron and the same profiles.tz for the same
--     reason: the server has no other way to know when evening is for anyone.
-- ============================================================

-- Realtime. A table not in the publication is simply never broadcast, and a project that
-- has not run this behaves exactly as it did before.
do $r$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'no supabase_realtime publication on this database; skipping';
    return;
  end if;
  foreach t in array array['posts', 'comments', 'likes', 'reactions', 'stories', 'story_likes',
                           'story_reactions', 'comment_likes', 'invites', 'group_members',
                           'friendships', 'messages', 'message_reactions', 'flags', 'flag_votes']
  loop
    if to_regclass('public.' || t) is not null
       and not exists (select 1 from pg_publication_tables
                        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $r$;

-- An update carries only the columns that changed unless the whole row is replicated, and
-- the app reads post_id and outcome off a flag being decided.
alter table public.flags replica identity full;

-- ---- somebody said yes
-- accept_invite() deletes the invite and writes the row, so the row is the only thing left
-- to hang this on. Which of the pair to tell is worked out by the function: it is whoever
-- did not just accept.
drop trigger if exists friendships_notify on public.friendships;
create trigger friendships_notify after insert on public.friendships
  for each row execute function public.notify_hook('accepted_friend');
drop trigger if exists group_members_notify on public.group_members;
create trigger group_members_notify after insert on public.group_members
  for each row execute function public.notify_hook('accepted_group');

-- ---- the end of somebody's day
-- One row per person per local day, so a retry or two crons overlapping cannot chase the
-- same person twice. Service role only, like wheel_reminders: no policies at all.
create table if not exists public.day_reminders (
  user_id uuid not null references public.profiles on delete cascade,
  day date not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.day_reminders enable row level security;

-- Whose evening it is right now, who is short, and by how much. The hour is 20:00 local:
-- late enough to be the end of the day, early enough to do something about it.
--
-- A post the group decided did not count is left out, exactly as the app leaves it out, or
-- the reminder would say a day was finished that the app shows as open.
create or replace function public.day_due_now()
returns table (user_id uuid, line text)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
  ), due as (
    select id, zone, (now() at time zone zone)::date as day
      from folk
     where extract(hour from (now() at time zone zone))::int = 20
  ), short as (
    select d.id as uid, d.day,
           q->>'metric' as metric,
           (q->>'target')::numeric as target,
           coalesce((
             select sum(po.amount) from public.posts po
              where po.group_id = g.id and po.user_id = d.id and po.day = d.day
                and po.metric = q->>'metric'
                and not exists (select 1 from public.flags f
                                 where f.post_id = po.id and f.outcome = 'upheld')
           ), 0) as did
      from due d
      join public.group_members gm on gm.user_id = d.id
      join public.groups g on g.id = gm.group_id
      cross join lateral jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q
      -- A rest day is not a day anybody is behind on.
     where (g.active_days is null or array_length(g.active_days, 1) is null
            or extract(dow from d.day)::int = any (g.active_days))
  ), behind as (
    select uid, day, metric, (target - did)::bigint as left_to_do
      from short where did < target
  ), claimed as (
    insert into public.day_reminders (user_id, day)
    select distinct uid, day from behind
    on conflict do nothing
    returning day_reminders.user_id as uid
  )
  -- The same metric in two groups is one number to the person reading it, so the largest
  -- of them is what is quoted rather than both.
  select c.uid, string_agg(x.what, ', ' order by x.what)
    from claimed c
    join lateral (
      select max(b.left_to_do)::text || ' ' || b.metric as what
        from behind b where b.uid = c.uid group by b.metric
    ) x on true
   group by c.uid;
$$;

-- The hourly cron already calls wheelday; it answers both questions now, so nothing new is
-- scheduled here. The function has to be redeployed for the second one to be asked.

-- Who did it. Every trigger above sends the row that changed, and for two of them the row
-- does not say who caused it: a friendship names a pair, and a membership names the person
-- who joined but not whether they joined or were put there. auth.uid() is the one thing
-- that knows, and it is only knowable here — by the time pg_net's call lands there is no
-- session left to ask. Every kind gains the field; nothing that ignores it changes.
create or replace function public.notify_hook() returns trigger
language plpgsql security definer set search_path = public as $$
declare secret text := coalesce((select value from private.config where key = 'hook_secret'), '');
begin
  if secret = '' then
    raise warning 'notify_hook: no hook_secret in private.config, so % notifications are not being sent', TG_ARGV[0];
    return new;
  end if;
  perform net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', secret),
    body    := jsonb_build_object('kind', TG_ARGV[0],
                                  'record', to_jsonb(new) || jsonb_build_object('actor', auth.uid()))
  );
  return new;
end $$;

-- ============================================================
-- v30 (a picture for a group): safe to run on an existing project.
--
-- The same bucket, the same crop, the same 512px square a person's picture is. What is
-- different is who may write one: the avatars policies key on the first folder being your
-- own user id, and a group is not a user.
--
-- So a group's picture lives at g/<group id>/<timestamp>.jpg, and the policy asks the same
-- question the groups table asks about editing one — are you in it. Any member can change
-- it, which is exactly what "members edit the group" already allows for its name and its
-- quotas, and a picture is not a stronger thing to change than the name.
-- ============================================================
alter table public.groups add column if not exists avatar_path text;

drop policy if exists "upload a group picture" on storage.objects;
drop policy if exists "replace a group picture" on storage.objects;
drop policy if exists "delete a group picture" on storage.objects;
-- The id is matched as digits before it is cast: a folder that is not a number would throw
-- rather than fail the check, and a policy that throws is a policy nobody can write past.
create policy "upload a group picture" on storage.objects for insert
  with check (bucket_id = 'avatars'
    and (storage.foldername(name))[1] = 'g'
    and (storage.foldername(name))[2] ~ '^[0-9]+$'
    and public.is_member(((storage.foldername(name))[2])::bigint));
create policy "replace a group picture" on storage.objects for update
  using (bucket_id = 'avatars'
    and (storage.foldername(name))[1] = 'g'
    and (storage.foldername(name))[2] ~ '^[0-9]+$'
    and public.is_member(((storage.foldername(name))[2])::bigint));
create policy "delete a group picture" on storage.objects for delete
  using (bucket_id = 'avatars'
    and (storage.foldername(name))[1] = 'g'
    and (storage.foldername(name))[2] ~ '^[0-9]+$'
    and public.is_member(((storage.foldername(name))[2])::bigint));
-- Reading needs nothing new: "avatars are public" already covers the whole bucket, the
-- same as it does for a person's picture.

-- ============================================================
-- v31 (the reminder functions are the cron's, not the world's): worth running.
--
-- wheel_due_now() and day_due_now() both *claim* what they return — a row per person per
-- cycle, per person per day — so that a retry or two overlapping cron runs cannot wake the
-- same person twice. That is the right design and it has a sharp edge: calling one is not a
-- read, it spends the reminder.
--
-- Postgres grants EXECUTE on a new function to PUBLIC, and PostgREST serves everything in
-- `public` to anybody holding the anon key, which ships inside index.html and is meant to.
-- So both were one POST away from anyone who viewed source, and repeated calls would have
-- claimed every pending reminder and sent none: no spin-day notification, no end-of-day
-- one, and nothing anywhere saying why.
--
-- Only the edge function needs them, and it connects as the service role. Nothing in the
-- app calls either one.
-- ============================================================
revoke all on function public.wheel_due_now() from public, anon, authenticated;
revoke all on function public.day_due_now() from public, anon, authenticated;
grant execute on function public.wheel_due_now() to service_role;
grant execute on function public.day_due_now() to service_role;

-- ============================================================
-- v32 (revoking from public is not enough on Supabase): worth running.
--
-- v27 tried to keep close_due_flags to signed-in accounts with `revoke all ... from public`
-- and it did not work. Supabase grants EXECUTE on functions in `public` to anon and to
-- authenticated *directly*, and revoking from PUBLIC does not remove a direct grant — so
-- the anon key, which ships inside index.html on purpose, could still call it. v31 worked
-- on the two reminder functions precisely because it named the roles.
--
-- Calling this one is harmless: it closes flags already past their deadline or already
-- fully voted, so it applies a rule that is true whether anyone calls it or not, and claims
-- nothing. It is revoked anyway, because a test in test/policies.test.sql says anon cannot
-- reach it, and a test that passes on a plain Postgres while the real database says
-- otherwise is worse than no test — it is a suite that has stopped describing the thing it
-- is pointed at.
--
-- Every other function anon can reach was checked at the same time and defends itself:
-- create_group answers "not signed in", accept_invite finds no invite, spin, sit_out and
-- use_challenge find no wheel and no spin. They read auth.uid() before they do anything, so
-- reaching them achieves nothing. Nothing else needs revoking.
-- ============================================================
revoke all on function public.close_due_flags() from public, anon;
grant execute on function public.close_due_flags() to authenticated;

-- v33 (an invite that travels as a link): worth running.
--
-- A group invite was only ever one account picking another out of their friends, which
-- cannot reach somebody who is not here yet. A code on the group turns the same invite
-- into a link that goes in a text message.
--
-- Multi-use and with no expiry, because that is what a link in a group chat has to be: one
-- person forwards it to four others and all four should land in the group. A link that
-- went somewhere it should not is taken out of service by rotating it, which is the second
-- argument to group_code() — a new code, and the old link stops working.
alter table public.groups add column if not exists join_code text unique;

-- URL-safe and alphanumeric: base64's three odd characters are folded away rather than
-- escaped, so the code survives being pasted into anything.
--
-- Built out of gen_random_uuid() rather than pgcrypto's gen_random_bytes(). On Supabase
-- pgcrypto is installed into the extensions schema, so `set search_path = public` on this
-- function puts it out of reach and the create fails with 42883. gen_random_uuid() has
-- been in pg_catalog since Postgres 13, which no search_path can hide, so there is no
-- extension to install and nothing to qualify. Twelve characters of a 16-byte value is 72
-- bits, which is not worth guessing at.
create or replace function public.new_join_code() returns text
language sql volatile set search_path = public as $$
  select substr(translate(encode(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/=', 'xyz'), 1, 12);
$$;

-- The code for a group you are in, made the first time anybody asks for it.
create or replace function public.group_code(gid bigint, rotate boolean default false) returns text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  if not public.is_member(gid) then raise exception 'not a member of that group'; end if;
  select join_code into c from public.groups where id = gid;
  if c is null or rotate then
    loop
      c := public.new_join_code();
      begin
        update public.groups set join_code = c where id = gid;
        exit;
      exception when unique_violation then                  -- astronomically unlikely; still cheap to handle
      end;
    end loop;
  end if;
  return c;
end $$;

-- What a link may say before you are in: the name of the group it points at, and nothing
-- else. Reachable without an account, because whoever opened the link has not got one yet.
create or replace function public.code_group(code text) returns table (id bigint, name text)
language sql security definer stable set search_path = public as $$
  select g.id, g.name from public.groups g where g.join_code = code;
$$;

-- Joining. security definer because somebody who is not in the group yet has no business
-- writing to its member list on their own account. Already in gives the same answer, so a
-- link opened twice is not an error.
create or replace function public.join_by_code(code text) returns bigint
language plpgsql security definer set search_path = public as $$
declare gid bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select id into gid from public.groups where join_code = code;
  if gid is null then raise exception 'that invite link is not valid'; end if;
  insert into public.group_members (group_id, user_id) values (gid, auth.uid()) on conflict do nothing;
  return gid;
end $$;

-- Naming the roles, not PUBLIC: Supabase grants execute on functions in public to anon and
-- authenticated directly, and revoking from PUBLIC leaves those grants standing. v32 is
-- the same lesson.
revoke all on function public.new_join_code() from public, anon, authenticated;
revoke all on function public.group_code(bigint, boolean) from public, anon;
revoke all on function public.join_by_code(text) from public, anon;
revoke all on function public.code_group(text) from public;
grant execute on function public.group_code(bigint, boolean) to authenticated;
grant execute on function public.join_by_code(text) to authenticated;
grant execute on function public.code_group(text) to anon, authenticated;

-- v34 (one decision a day, per person): worth running. Needs wheelday redeployed after.
--
-- There were two reminders and they did not know about each other: spin day, and a nudge
-- at 20:00 for anybody short. Three would have been three ways to be woken by the same
-- app on the same evening, so this replaces the second with a single decision taken once
-- per person per day, which is the only way to promise what lands.
--
-- What it promises: somebody using the app gets the window opening, and possibly a last
-- call. Somebody who has not opened it in three days gets one message instead of the
-- window one, not as well as it. Nobody ever gets both.

-- When the app was last opened. Not when they signed in — an account can stay signed in
-- for months without anyone looking at it, and "lapsed" is about looking.
alter table public.profiles add column if not exists seen_at timestamptz not null default now();

-- day_reminders held one row per person per day, which was enough while there was one
-- kind of reminder. The kind is part of what is claimed now.
alter table public.day_reminders add column if not exists kind text not null default 'lastcall';
alter table public.day_reminders drop constraint if exists day_reminders_pkey;
alter table public.day_reminders add primary key (user_id, day, kind);

-- A prompt that lands at the same minute every day is an alarm clock, and an alarm clock
-- gets turned off. The hour is a hash of the person and the date, so it moves around the
-- day for them but never moves within a day: the hourly cron can ask "is it now" without
-- anything being written down in advance, and a retry an hour later cannot shift it.
--
-- hashtext can return the one negative number whose abs() overflows, so it is widened
-- before it is made positive.
create or replace function public.slot_hour(uid uuid, d date) returns int
language sql immutable set search_path = public as $$
  select 10 + (abs(hashtext(uid::text || d::text)::bigint) % 10)::int;   -- 10:00 to 19:00
$$;

-- The window runs from the prompt to midnight, so the last quarter of it depends on when
-- the prompt went. Never later than 22:00: a message at ten to midnight is not a last
-- call, it is a notification about something you can no longer do.
create or replace function public.lastcall_hour(h int) returns int
language sql immutable set search_path = public as $$
  select least(22, h + ceil(0.75 * (24 - h))::int);
$$;

-- The one decision. Everything about who gets what today is settled here, and the claim is
-- what makes it a decision rather than a suggestion: two callers racing, or a cron firing
-- twice, cannot both take the same person and kind.
create or replace function public.notices_due_now()
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.seen_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       -- nobody is reminded about a group they are not in
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, seen_at,
           (now() at time zone zone)::date as day,
           extract(hour from (now() at time zone zone))::int as hr
      from folk
  ), plan as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           (w.seen_at < now() - interval '3 days') as lapsed,
           exists (select 1 from public.posts po where po.user_id = w.id and po.day = w.day) as posted
      from whenIs w
  ), want as (
    -- Exactly one of the first two can match, because they are the same hour and lapsed is
    -- a yes or a no. The third is a different hour, and never fires for somebody lapsed.
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed
    union all
    select id, day, 'open'::text, 24 - slot from plan where hr = slot and not lapsed
    union all
    select id, day, 'lastcall'::text, 24 - hr from plan where hr = lc and not lapsed and not posted
  ), pick as (
    -- Which group the message is about: the one where the most other people have already
    -- posted today, because that is the one worth mentioning.
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates
      from want w
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours, coalesce(p.gname, ''), coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;

-- day_due_now() is what this replaces. Left in place would be a second claim on the same
-- table under a default kind, which is the double-send this block exists to stop.
drop function if exists public.day_due_now();

-- The same shape as v31, and the grant matters as much as the revoke: on a plain Postgres
-- every role reaches a new function through PUBLIC, so revoking from PUBLIC takes it away
-- from the cron too. Only the edge function needs this one, and it connects as the service
-- role. The two helpers are called from inside a security definer function, which runs as
-- its owner, so nothing needs to reach them directly at all.
revoke all on function public.slot_hour(uuid, date) from public, anon, authenticated;
revoke all on function public.lastcall_hour(int) from public, anon, authenticated;
revoke all on function public.notices_due_now() from public, anon, authenticated;
grant execute on function public.notices_due_now() to service_role;

-- v35 (something back for sharing): worth running.
--
-- The first time anybody in a group shares a recap or a streak card out of the app, the
-- group gets to choose the mark that sits beside its streak. Once per group, not once per
-- person: it is the group's streak on the card, so it is the group's to unlock.
--
-- No new table and no function. Members can already update their own group, which is
-- exactly who is allowed to set these.
alter table public.groups add column if not exists shared_at timestamptz;
alter table public.groups add column if not exists mark text;

-- v36 (the story sweep moves off pg_cron): worth running. Needs wheelday redeployed.
--
-- stories-expire deleted the rows and then the files. Supabase now refuses direct deletion
-- from storage.objects, and pg_cron runs a job body as one transaction — so the second
-- statement's error rolled back the first and nothing expired at all. Found on 2026-09-22
-- failing 24 times out of 24 runs, with ten expired stories still sitting there. Nothing
-- anywhere said so, because a cron failure is only visible in cron.job_run_details.
--
-- Deleting a file is the storage API's job, so it moves to the function that already runs
-- on this beat and already holds the service key. Unscheduled rather than rewritten:
-- two things deleting the same rows is the shape of bug v34 exists to prevent.
select cron.unschedule('stories-expire') where exists (select 1 from cron.job where jobname = 'stories-expire');

-- v37 (a failing cron job says so): worth running. Needs wheelday redeployed after.
--
-- stories-expire failed 24 times out of 24 runs and nothing anywhere said so. A cron
-- failure is invisible: no error in the app, nothing in the logs anybody reads, no user
-- complaint. The only record is cron.job_run_details, and nothing looks at it unless a
-- person thinks to.
--
-- PostgREST only serves the public schema, so the edge function cannot read that table
-- directly. This is the window onto it, and nothing but the cron's own function may look
-- through it.
--
-- cron.job_run_details is written schema-qualified rather than left to the search_path.
-- That is the v33 lesson: `set search_path = public` hid pgcrypto and the create failed
-- with 42883, so anything outside public is named in full here.
create or replace function public.cron_health(hours int default 24)
returns table (jobname text, failures bigint, last_message text)
language sql security definer set search_path = public as $$
  select coalesce(j.jobname, 'unnamed job ' || r.jobid::text),
         count(*),
         (array_agg(r.return_message order by r.start_time desc))[1]
    from cron.job_run_details r
    left join cron.job j on j.jobid = r.jobid
   where r.status = 'failed'
     and r.start_time > now() - make_interval(hours => hours)
   group by 1
   order by 2 desc;
$$;

revoke all on function public.cron_health(int) from public, anon, authenticated;
grant execute on function public.cron_health(int) to service_role;

-- v38 (three things the evening message was getting wrong): worth running. Needs wheelday
-- redeployed after.
--
-- 1. Last call only fired for somebody who had posted NOTHING. v34 wrote it that way and
--    narrowed what v29 used to do: the old 20:00 nudge went to anyone SHORT of the quota,
--    so twenty of fifty pushups still got told. Under v34 it got silence — short, late,
--    and nothing said. Worse, the check was not scoped to a group, so posting in one
--    silenced the evening for every other one too.
-- 2. Lapsed keyed on not having OPENED the app. Somebody who opens it every day and never
--    posts is not drifting away, they are here and not doing the thing, and they were
--    getting the cheerful window prompt as if all were well.
-- 3. A wheel challenge could run out with nothing said. The only wheel notification was
--    spin day, at the START of a cycle. Nothing ever looked at whether the challenge was
--    actually finished before the cycle closed.
--
-- The evening still carries at most one message. A challenge about to run out is the more
-- urgent of the two, so it takes the hour and last call stands down.

-- How many days of a challenge are really done: days in the cycle where the posts marked
-- with that spin meet the whole of that day's quota on their own. The same rule the app
-- draws, in the one other place that has to know it. A post the group voided is left out,
-- exactly as everywhere else.
create or replace function public.challenge_day_count(p_spin bigint, p_today date)
returns int language sql stable set search_path = public as $$
  with s as (
    select sp.id, sp.user_id, sp.cycle, w.every_days, w.starts_on, g.quotas
      from public.spins sp
      join public.wheels w on w.id = sp.wheel_id
      join public.groups g on g.id = w.group_id
     where sp.id = p_spin
  ), span as (
    select s.*, (s.starts_on + (s.cycle * s.every_days))::date as c0,
                least((s.starts_on + ((s.cycle + 1) * s.every_days - 1))::date, p_today) as c1
      from s
  ), d as (
    select span.*, gs::date as day
      from span, lateral generate_series(span.c0, span.c1, interval '1 day') gs
     where span.c1 >= span.c0
  )
  select count(*)::int from d
   where jsonb_array_length(coalesce(d.quotas, '[]'::jsonb)) > 0
     and not exists (
       select 1 from jsonb_array_elements(d.quotas) q
        where coalesce((
                select sum(po.amount) from public.posts po
                 where po.spin_id = d.id and po.user_id = d.user_id and po.day = d.day
                   and po.metric = q->>'metric'
                   and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
              ), 0) < (q->>'target')::numeric);
$$;

-- How many it needs. A wheel with a day wheel on it says so on the spin; one without means
-- every day it is running. Read off the wheel rather than the spin so it is right for
-- spins taken before that rule existed, which is what the app does too.
create or replace function public.challenge_required(p_spin bigint)
returns int language sql stable set search_path = public as $$
  select case when exists (select 1 from public.wheel_stages st
                            where st.wheel_id = sp.wheel_id and st.kind = 'days')
              then sp.days_required else w.every_days end
    from public.spins sp join public.wheels w on w.id = sp.wheel_id
   where sp.id = p_spin;
$$;

-- Dropped rather than replaced: this one gains three columns, and Postgres will not let
-- create-or-replace change a function's return type. Nothing depends on it by name except
-- the edge function that calls it over REST.
drop function if exists public.notices_due_now();

create function public.notices_due_now()
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (now() at time zone zone)::date as day,
           extract(hour from (now() at time zone zone))::int as hr
      from folk
  ), plan as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           -- Lapsed is about not posting, not about not looking. An account younger than
           -- the window is new rather than lapsed, and is left alone.
           (w.created_at < now() - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3)) as lapsed
      from whenIs w
  ), short as (
    -- Per group and per quota, what is still owed today. A rest day is not a day anybody
    -- is behind on, and a voided post never counted.
    select pl.id as uid, pl.day, g.id as gid, g.name as gname,
           q->>'metric' as metric,
           ((q->>'target')::numeric - coalesce((
              select sum(po.amount) from public.posts po
               where po.group_id = g.id and po.user_id = pl.id and po.day = pl.day
                 and po.metric = q->>'metric'
                 and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
            ), 0))::bigint as owed
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q
     where (g.active_days is null or array_length(g.active_days, 1) is null
            or extract(dow from pl.day)::int = any (g.active_days))
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from short where owed > 0 group by uid, day
  ), closing as (
    -- A challenge whose cycle shuts today and is not finished. Sitting a cycle out is a
    -- decision about it, so it is not unfinished.
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed
    union all
    select id, day, 'open'::text, 24 - slot from plan where hr = slot and not lapsed
    union all
    -- The evening holds one message. A challenge running out tonight is the more urgent,
    -- so last call stands down for anybody who is getting that instead.
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.lc and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           b.line, c.done, c.needs, c.wname
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), p.gname, ''), coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;

revoke all on function public.challenge_day_count(bigint, date) from public, anon, authenticated;
revoke all on function public.challenge_required(bigint) from public, anon, authenticated;
revoke all on function public.notices_due_now() from public, anon, authenticated;
grant execute on function public.notices_due_now() to service_role;

-- v39 (muting a group): worth running.
--
-- Notifications were one switch for the whole app. Somebody who found one group's chat
-- noisy had to turn off the reminders the app exists for in order to quiet it, which is
-- how an app gets its notifications switched off for good.
--
-- The flag sits on the membership rather than the group: it is one person's decision about
-- one group, not a property of the group, and everybody else in it carries on as before.
alter table public.group_members add column if not exists muted boolean not null default false;

-- Set through a function rather than an update policy. A policy allowing `user_id =
-- auth.uid()` on both sides would also allow rewriting group_id on your own row, which is
-- joining any group you can name — the check sees the new row, and the new row is still
-- yours. A function changes the one column and nothing else.
create or replace function public.mute_group(gid bigint, on_off boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member(gid) then raise exception 'not a member of that group'; end if;
  update public.group_members set muted = on_off
   where group_id = gid and user_id = auth.uid();
end $$;

revoke all on function public.mute_group(bigint, boolean) from public, anon;
grant execute on function public.mute_group(bigint, boolean) to authenticated;

-- v40 (a job that is gone is not failing): worth running. No redeploy needed.
--
-- v37 alerted on "unnamed job 3 has failed 17 times" at midnight UTC on 2026-09-23. Job 3
-- was stories-expire, which v36 had already unscheduled that morning. Its failures were
-- still in cron.job_run_details and still inside the 24-hour window, and the left join
-- kept them while losing the name — so the alert described a problem already fixed, about
-- a job it could no longer name.
--
-- Only jobs that are still scheduled and switched on are asked about. A failure on a job
-- that no longer runs is history, not something anybody can act on.
create or replace function public.cron_health(hours int default 24)
returns table (jobname text, failures bigint, last_message text)
language sql security definer set search_path = public as $$
  select coalesce(j.jobname, 'job ' || r.jobid::text),
         count(*),
         (array_agg(r.return_message order by r.start_time desc))[1]
    from cron.job_run_details r
    join cron.job j on j.jobid = r.jobid and j.active
   where r.status = 'failed'
     and r.start_time > now() - make_interval(hours => hours)
   group by 1
   order by 2 desc;
$$;

revoke all on function public.cron_health(int) from public, anon, authenticated;
grant execute on function public.cron_health(int) to service_role;

-- v40 (an invite from somebody, not just to something): worth running.
--
-- v33 put one invite link on each group. That link knew where it led but not who sent it,
-- so joining put you in the group and left you a stranger to whoever brought you. A link
-- per person per group knows both, and joining through one now makes you friends with the
-- person who sent it as well as a member.
--
-- The inviter cannot travel in the URL beside the code: anybody could edit it and be made
-- friends with whoever they liked. It lives here, against a code only the server hands out.
--
-- Links sent before this keep working. They were group links and still are; they just
-- cannot make a friendship, because nothing ever recorded who sent them.
create table if not exists public.invite_links (
  code text primary key,
  group_id bigint not null references public.groups on delete cascade,
  inviter_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  unique (group_id, inviter_id)
);
-- Row level security on and no policies: the three functions below are the only way in,
-- which keeps the codes themselves out of reach of anybody browsing the table.
alter table public.invite_links enable row level security;

-- Your own link for a group you are in, made the first time you ask. rotate => a new one,
-- which is how a link that went somewhere it should not is taken out of service.
create or replace function public.my_invite_code(gid bigint, rotate boolean default false) returns text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  if not public.is_member(gid) then raise exception 'not a member of that group'; end if;
  select code into c from public.invite_links where group_id = gid and inviter_id = auth.uid();
  if c is not null and not rotate then return c; end if;
  loop
    c := public.new_join_code();
    -- Unique across both kinds of link, so a code can only ever mean one thing.
    exit when not exists (select 1 from public.invite_links where code = c)
          and not exists (select 1 from public.groups where join_code = c);
  end loop;
  insert into public.invite_links (code, group_id, inviter_id) values (c, gid, auth.uid())
  on conflict (group_id, inviter_id) do update set code = excluded.code, created_at = now();
  return c;
end $$;

-- What the landing page may say before anybody has an account: who sent it, which group,
-- what the group does and how many are in it. Nothing else — no member names, no posts.
-- Dropped rather than replaced because the columns it returns have changed.
drop function if exists public.code_group(text);
create function public.code_group(code text)
returns table (id bigint, name text, inviter text, quotas jsonb, members int)
language sql security definer stable set search_path = public as $$
  select g.id, g.name,
         coalesce(p.display_name, p.username),
         coalesce(g.quotas, '[]'::jsonb),
         (select count(*)::int from public.group_members gm where gm.group_id = g.id)
    from public.groups g
    left join public.invite_links l on l.code = code_group.code and l.group_id = g.id
    left join public.profiles p on p.id = l.inviter_id
   where g.id = coalesce(
           (select l2.group_id from public.invite_links l2 where l2.code = code_group.code),
           (select g2.id from public.groups g2 where g2.join_code = code_group.code));
$$;

-- Joining. A person's link also makes you friends with them; an old group link does not,
-- because it never knew who sent it. Following your own link joins nothing new and makes
-- nobody your friend.
create or replace function public.join_by_code(code text) returns bigint
language plpgsql security definer set search_path = public as $$
declare gid bigint; who uuid; me uuid := auth.uid();
begin
  if me is null then raise exception 'not signed in'; end if;
  select l.group_id, l.inviter_id into gid, who from public.invite_links l where l.code = join_by_code.code;
  if gid is null then
    select g.id into gid from public.groups g where g.join_code = join_by_code.code;
  end if;
  if gid is null then raise exception 'that invite link is not valid'; end if;
  insert into public.group_members (group_id, user_id) values (gid, me) on conflict do nothing;
  if who is not null and who <> me then
    insert into public.friendships (a, b) values (least(me, who), greatest(me, who)) on conflict do nothing;
    -- A friend request already sitting between the two is answered by this, not left open.
    delete from public.invites
     where type = 'friend' and ((from_user = me and to_user = who) or (from_user = who and to_user = me));
  end if;
  return gid;
end $$;

revoke all on function public.my_invite_code(bigint, boolean) from public, anon;
revoke all on function public.join_by_code(text) from public, anon;
revoke all on function public.code_group(text) from public;
grant execute on function public.my_invite_code(bigint, boolean) to authenticated;
grant execute on function public.join_by_code(text) to authenticated;
grant execute on function public.code_group(text) to anon, authenticated;

-- ============================================================
-- v41 (editing a caption): safe to run on an existing project.
-- Editing a caption was added to the app and never reached the database. post_edit_guard()
-- puts every column of a post back as it was except the profile flag, the caption among
-- them, so an edit showed on the phone that made it and was gone on the next load.
-- The caption is the one part of a post that was typed rather than done, so it is the one
-- part let through. The numbers, the day, the file and the challenge stay exactly as the
-- group saw them.
-- ============================================================
create or replace function public.post_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.id := old.id; new.user_id := old.user_id; new.group_id := old.group_id;
  new.metric := old.metric; new.amount := old.amount; new.day := old.day;
  new.video_path := old.video_path; new.created_at := old.created_at;
  new.challenge := old.challenge; new.spin_id := old.spin_id;
  return new;
end $$;

-- ============================================================
-- v42 (real email, and a username chosen after signing up): safe to run on an existing
-- project, but DO NOT run it until the app on main is the one that expects it — an
-- account created between the two is an account with no username and no screen asking
-- for one, and the old app still offers recovery codes this block takes away.
--
-- Signing up becomes email and a password, confirmed with a code from the email. The
-- username, the name and the rest are the next step rather than part of it, so a profile
-- exists before it is filled in: a null username is what "not set up yet" means, and the
-- app will not let anybody past that screen until it is not null.
--
-- Recovery codes go. A forgotten password is reset with a code sent to the account's
-- email, which every new account has and every old one is asked for.
-- ============================================================

-- The check only applied to a value, so it already tolerates null; the NOT NULL is what
-- has to go. Unique still holds, and Postgres lets any number of rows be null under it.
alter table public.profiles alter column username drop not null;

alter table public.profiles add column if not exists birthday date;
alter table public.profiles add column if not exists gender text;
alter table public.profiles drop constraint if exists profiles_gender_ok;
alter table public.profiles add constraint profiles_gender_ok
  check (gender is null or gender in ('woman', 'man', 'other', 'unsaid'));
-- A birthday in the future is a typo, and one before 1900 is a different typo. Neither is
-- worth a screen of its own, and both are worth refusing.
alter table public.profiles drop constraint if exists profiles_birthday_sane;
alter table public.profiles add constraint profiles_birthday_sane
  check (birthday is null or (birthday > date '1900-01-01' and birthday < current_date));

-- A signup no longer carries a username, so the row is created without one. Written to
-- cope with either, because accounts made by the old app still arrive with one.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username)
    values (new.id, nullif(lower(coalesce(new.raw_user_meta_data->>'username', '')), ''));
  return new;
end $$;

-- Whether somebody has finished setting up. Used by the app to decide what to draw, and
-- by the policy below so half-made accounts cannot be found or invited.
create or replace function public.is_set_up(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = uid and username is not null);
$$;

-- Usernames stay readable — that is how anybody is found — but a row with no username on
-- it yet is nobody's business but its owner's.
drop policy if exists "usernames are public" on public.profiles;
create policy "usernames are public" on public.profiles for select
  using (username is not null or id = auth.uid());

-- Claiming a username is an edit of your own row, which was already allowed. What was not
-- checked is that it only happens once: a username people have learned is not a thing to
-- swap out from under them, and the app offers no way to.
create or replace function public.profile_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.username is not null and new.username is distinct from old.username then
    raise exception 'a username cannot be changed once it is taken';
  end if;
  new.id := old.id;
  return new;
end $$;

drop trigger if exists profiles_edit_guard on public.profiles;
create trigger profiles_edit_guard before update on public.profiles
  for each row execute function public.profile_edit_guard();

-- The codes and the record of failed tries. The function that used them is deleted
-- alongside this (supabase functions delete recovery); nothing else reads either table.
drop table if exists public.recovery_attempts;
drop table if exists public.recovery_codes;

-- ============================================================
-- v43 (one row per person, for you rather than for the app): run it after v42.
--
-- The app keeps a person in two places because Supabase does: the address and whether it
-- has been confirmed live in auth.users, and everything they chose about themselves lives
-- in public.profiles. Looking somebody up therefore means two screens in the dashboard.
--
-- This is the join, and it lives in `private` on purpose. PostgREST serves the schemas it
-- is told to, which are public and graphql_public; a view of email addresses in public
-- would be an endpoint handing them out. Nothing is granted on `private`, so only the
-- owner reaches it — which is what the SQL editor runs as.
--
--   select * from private.people;
--   select * from private.people where email ilike '%@gmail.com';
--   select * from private.people where not confirmed;
-- ============================================================
create schema if not exists private;

-- Dropped rather than replaced: CREATE OR REPLACE VIEW can only add columns on the end,
-- so a version of this that was run before v42 and had no birthday in it could never be
-- replaced by this one.
drop view if exists private.people;
create view private.people as
  select
    p.id,
    u.email,
    u.email_confirmed_at is not null           as confirmed,
    p.username,
    p.display_name                             as full_name,
    p.birthday,
    -- Worked out rather than stored, because an age written down is wrong within a year.
    case when p.birthday is null then null
         else extract(year from age(p.birthday))::int end as age,
    p.gender,
    p.bio,
    p.username is not null                     as finished_setup,
    u.created_at                               as signed_up,
    u.last_sign_in_at                          as last_seen
  from public.profiles p
  join auth.users u on u.id = p.id;

comment on view private.people is
  'Everything about one person in one row: the address from auth.users, the rest from public.profiles. Private on purpose — a view of email addresses in the public schema would be served by the API.';

-- ============================================================
-- v44 (replying to a comment or a message): safe to run on an existing project. Run it
-- before the app that uses it goes out, and redeploy notify after it.
--
-- A reply is a comment or a message that points at the one it answers. A comment's reply
-- goes when the comment it answers goes, the way every comment section does it; a message
-- keeps its reply when the one it quoted is deleted, and just stops quoting it.
-- ============================================================
alter table public.comments add column if not exists reply_to bigint
  references public.comments (id) on delete cascade;
alter table public.messages add column if not exists reply_to bigint
  references public.messages (id) on delete set null;

-- A reply stays where the thing it answers is. Without this a reply could point at a
-- comment on a post in another group, and the notification it sends would tell somebody
-- about a conversation they cannot open.
create or replace function public.reply_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.reply_to is null then return new; end if;
  if tg_table_name = 'comments' then
    if not exists (select 1 from public.comments c where c.id = new.reply_to and c.post_id = new.post_id) then
      raise exception 'a reply has to be on the same post as the comment it answers';
    end if;
  elsif not exists (select 1 from public.messages m where m.id = new.reply_to
        and m.group_id is not distinct from new.group_id
        and m.a is not distinct from new.a and m.b is not distinct from new.b) then
    raise exception 'a reply has to be in the same chat as the message it answers';
  end if;
  return new;
end $$;

drop trigger if exists comments_reply_guard on public.comments;
create trigger comments_reply_guard before insert or update of reply_to on public.comments
  for each row execute function public.reply_guard();
drop trigger if exists messages_reply_guard on public.messages;
create trigger messages_reply_guard before insert or update of reply_to on public.messages
  for each row execute function public.reply_guard();

-- ============================================================
-- v45 (your own streak first, and a forfeit a crew can agree on): safe to run on an
-- existing project. Run it before the app that uses it goes out, and redeploy notify and
-- wheelday after it.
--
-- Streaks are still worked out from posts on the phone; nothing here stores one. What is
-- new is when somebody joined a group (a day before they were in it is not one they could
-- have missed), a forfeit a group can set, and a record of forfeits owed and paid.
-- ============================================================

-- Rows already there stay null and are read as "since the group began". Only new rows
-- are stamped, so nobody's history moves.
alter table public.group_members add column if not exists joined_at timestamptz;
alter table public.group_members alter column joined_at set default now();

-- A forfeit is a line of text, never money. Whoever made the group sets it or clears it
-- (anyone in the group, once that person has left); it applies from the moment it is set,
-- so setting one never reaches back over days that were missed before it existed.
alter table public.groups add column if not exists forfeit text;
alter table public.groups add column if not exists forfeit_since timestamptz;
alter table public.groups drop constraint if exists groups_forfeit_short;
alter table public.groups add constraint groups_forfeit_short
  check (forfeit is null or char_length(btrim(forfeit)) between 1 and 60);

create or replace function public.forfeit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.forfeit := nullif(btrim(coalesce(new.forfeit, '')), '');
  if new.forfeit is distinct from old.forfeit then
    if auth.uid() is not null and old.created_by is not null and old.created_by <> auth.uid() then
      raise exception 'only whoever made the group can change its forfeit';
    end if;
    if new.forfeit is null then new.forfeit_since := null;
    elsif old.forfeit is null then new.forfeit_since := now();
    else new.forfeit_since := old.forfeit_since;           -- reworded, not a new forfeit
    end if;
  else
    new.forfeit_since := old.forfeit_since;
  end if;
  return new;
end $$;

drop trigger if exists groups_forfeit_guard on public.groups;
create trigger groups_forfeit_guard before update on public.groups
  for each row execute function public.forfeit_guard();

-- Owed or paid. Who owes what is worked out from posts, on the phone, when it is looked at;
-- this only remembers two things about a day somebody missed: that the group has been
-- told (a row with nothing settled), and that somebody else marked it paid.
create table if not exists public.forfeit_settlements (
  group_id bigint not null references public.groups on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  day date not null,
  settled_at timestamptz,
  settled_by uuid references public.profiles on delete set null,
  primary key (group_id, user_id, day),
  constraint forfeit_settled_whole check ((settled_at is null) = (settled_by is null)),
  constraint forfeit_not_by_self check (settled_by is null or settled_by <> user_id)
);
alter table public.forfeit_settlements enable row level security;

drop policy if exists "the group sees its forfeits" on public.forfeit_settlements;
drop policy if exists "the group notes a forfeit" on public.forfeit_settlements;
drop policy if exists "somebody else marks it paid" on public.forfeit_settlements;
create policy "the group sees its forfeits" on public.forfeit_settlements for select
  using (public.is_member(group_id));
-- Noting one, or marking one paid in the same write. Only about somebody in the group, and
-- only ever paid by somebody other than the person who owed it.
create policy "the group notes a forfeit" on public.forfeit_settlements for insert
  with check (public.is_member(group_id)
    and exists (select 1 from public.group_members m where m.group_id = forfeit_settlements.group_id and m.user_id = forfeit_settlements.user_id)
    and (settled_by is null or (settled_by = auth.uid() and user_id <> auth.uid())));
create policy "somebody else marks it paid" on public.forfeit_settlements for update
  using (public.is_member(group_id) and user_id <> auth.uid())
  with check (public.is_member(group_id) and user_id <> auth.uid() and settled_by = auth.uid() and settled_at is not null);

-- Paid stays paid, and a row stays about the day and the person it was written for.
create or replace function public.forfeit_settle_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.group_id := old.group_id; new.user_id := old.user_id; new.day := old.day;
  if old.settled_at is not null then
    new.settled_at := old.settled_at; new.settled_by := old.settled_by;
  end if;
  return new;
end $$;
drop trigger if exists forfeit_settle_guard on public.forfeit_settlements;
create trigger forfeit_settle_guard before update on public.forfeit_settlements
  for each row execute function public.forfeit_settle_guard();

-- The group hears once when somebody owes, and the person who owed hears when it is paid.
drop trigger if exists forfeits_notify on public.forfeit_settlements;
create trigger forfeits_notify after insert on public.forfeit_settlements
  for each row execute function public.notify_hook('forfeit');
drop trigger if exists forfeits_paid_notify on public.forfeit_settlements;
create trigger forfeits_paid_notify after update of settled_at on public.forfeit_settlements
  for each row when (old.settled_at is null and new.settled_at is not null)
  execute function public.notify_hook('forfeit_paid');

-- The invite page can say what the forfeit is before anybody has an account.
drop function if exists public.code_group(text);
create function public.code_group(code text)
returns table (id bigint, name text, inviter text, quotas jsonb, members int, forfeit text)
language sql security definer stable set search_path = public as $$
  select g.id, g.name,
         coalesce(p.display_name, p.username),
         coalesce(g.quotas, '[]'::jsonb),
         (select count(*)::int from public.group_members gm where gm.group_id = g.id),
         g.forfeit
    from public.groups g
    left join public.invite_links l on l.code = code_group.code and l.group_id = g.id
    left join public.profiles p on p.id = l.inviter_id
   where g.id = coalesce(
           (select l2.group_id from public.invite_links l2 where l2.code = code_group.code),
           (select g2.id from public.groups g2 where g2.join_code = code_group.code));
$$;
revoke all on function public.code_group(text) from public;
grant execute on function public.code_group(text) to anon, authenticated;

-- ============================================================
-- v46 (what the app stores need): safe to run on an existing project. Run it before the
-- app that uses it goes out, and redeploy notify after it (it adds the `report` kind).
--
-- Four things Apple and Google ask of an app where people post to each other: a way to
-- report something, a way to block somebody, a way for a group to take a post down, and a
-- way to delete your own account from inside the app.
-- ============================================================

-- A report. Written by the person reporting and read by nobody through the API: there is
-- no select policy, so only the owner (the SQL editor) sees them, in private.open_reports.
-- The reported person is a plain uuid, not a reference, so the report outlives an account
-- deleted to get away from it. body and media_path are what was on screen when it was
-- reported, because the thing itself may be deleted before anybody looks.
create table if not exists public.reports (
  id bigint generated always as identity primary key,
  by_user uuid not null default auth.uid() references public.profiles on delete cascade,
  user_id uuid not null,
  what text not null check (what in ('post', 'story', 'comment', 'message', 'user')),
  thing_id bigint,
  group_id bigint,
  reason text not null check (reason in ('spam', 'harassment', 'hate', 'sexual', 'violence', 'self_harm', 'fake', 'other')),
  details text not null default '' check (char_length(details) <= 500),
  body text not null default '' check (char_length(body) <= 1000),
  media_path text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution text,
  check ((what = 'user') = (thing_id is null))
);
alter table public.reports enable row level security;
drop policy if exists "file a report" on public.reports;
create policy "file a report" on public.reports for insert
  with check (by_user = auth.uid() and user_id <> auth.uid() and resolved_at is null and resolution is null);

-- Who hears about a report the moment it is filed. Nothing reads this but the notify
-- function, which runs as the service role. Add yourself once:
--   insert into public.moderators select id from public.profiles where username = 'ari';
create table if not exists public.moderators (
  user_id uuid primary key references public.profiles on delete cascade
);
alter table public.moderators enable row level security;

drop trigger if exists reports_notify on public.reports;
create trigger reports_notify after insert on public.reports
  for each row execute function public.notify_hook('report');

-- A block is one person's decision about another. The app hides everything the blocked
-- person made from the one who blocked them; the database ends any friendship between
-- them and cancels invites both ways, so neither can be pulled back into the other's list.
create table if not exists public.blocks (
  by_user uuid not null default auth.uid() references public.profiles on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (by_user, user_id),
  check (by_user <> user_id)
);
alter table public.blocks enable row level security;
drop policy if exists "own blocks" on public.blocks;
create policy "own blocks" on public.blocks for all
  using (by_user = auth.uid()) with check (by_user = auth.uid());

create or replace function public.block_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.friendships where a = least(new.by_user, new.user_id) and b = greatest(new.by_user, new.user_id);
  delete from public.invites where (from_user = new.by_user and to_user = new.user_id)
                               or (from_user = new.user_id and to_user = new.by_user);
  return new;
end $$;
drop trigger if exists blocks_cleanup on public.blocks;
create trigger blocks_cleanup after insert on public.blocks
  for each row execute function public.block_cleanup();

-- Whoever made a group can take any post out of it: the row, and the file behind it.
drop policy if exists "the group's maker removes posts" on public.posts;
create policy "the group's maker removes posts" on public.posts for delete
  using (exists (select 1 from public.groups g where g.id = posts.group_id and g.created_by = auth.uid()));
drop policy if exists "the group's maker removes proof" on storage.objects;
create policy "the group's maker removes proof" on storage.objects for delete
  using (bucket_id = 'proof' and exists (select 1 from public.groups g
    where g.id::text = (storage.foldername(name))[1] and g.created_by = auth.uid()));

-- Every file somebody uploaded, including proof in groups they have since left (which the
-- posts policy no longer lets them read). The app deletes these through Storage before it
-- deletes the account, because Storage keeps files a database delete cannot reach.
create or replace function public.my_files()
returns table (bucket text, path text)
language sql security definer stable set search_path = public as $$
  select 'proof', video_path from public.posts where user_id = auth.uid()
  union all
  select 'stories', media_path from public.stories where user_id = auth.uid() and media_path is not null;
$$;
revoke all on function public.my_files() from public, anon, authenticated;
grant execute on function public.my_files() to authenticated;

-- Deleting your own account. Everything is keyed on the account with on delete cascade,
-- so removing the auth user removes the profile and every row that hangs off it. A group
-- you made that nobody else is in goes as well; one with other people in it stays theirs.
-- A file still owned by the account (a group picture) is let go of first, since Storage
-- will not let an account that owns files be deleted.
create or replace function public.delete_account() returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not signed in'; end if;
  delete from public.groups g where g.created_by = uid
    and not exists (select 1 from public.group_members m where m.group_id = g.id and m.user_id <> uid);
  begin update storage.objects set owner = null where owner = uid; exception when others then null; end;
  begin update storage.objects set owner_id = null where owner_id = uid::text; exception when others then null; end;
  delete from auth.users where id = uid;
end $$;
revoke all on function public.delete_account() from public, anon, authenticated;
grant execute on function public.delete_account() to authenticated;

-- What is waiting for a decision, oldest first, with who is who. In `private`, like
-- private.people, so the API never serves it. MODERATION.md says what to do with each.
drop view if exists private.open_reports;
create view private.open_reports as
  select r.id, now() - r.created_at as waiting, r.what, r.reason, r.details,
         who.username as reported, who.email as reported_email, r.user_id as reported_id,
         r.body, r.media_path, r.thing_id, g.name as group_name,
         by_.username as reported_by, r.created_at
    from public.reports r
    left join private.people who on who.id = r.user_id
    left join private.people by_ on by_.id = r.by_user
    left join public.groups g on g.id = r.group_id
   where r.resolved_at is null
   order by r.created_at;

-- ============================================================
-- v47 (the welcome email): safe to run on an existing project. Deploy the `welcome`
-- function and give it a RESEND_API_KEY secret after it.
--
-- When the welcome email went out, so it goes out once. The function claims the row with
-- this before sending and hands it back if Resend refuses. Accounts that already exist
-- are left null on purpose: they only reach the function by finishing setup, and an
-- account finished long ago never does that again.
-- ============================================================
alter table public.profiles add column if not exists welcomed_at timestamptz;

-- ============================================================
-- v48 (editing a comment or a message): safe to run on an existing project. No redeploy.
--
-- Your own comment or message can be edited for 15 minutes after it was sent: long enough
-- to fix the typo you notice once it is up, short enough that nobody can rewrite what
-- was said after the conversation has moved on. An edited one says so. Only the words
-- change; who said it, where and when stay exactly as they were. The window is kept here
-- as well as in the app, because a rule only an app keeps is a suggestion.
-- ============================================================
alter table public.comments add column if not exists edited_at timestamptz;
alter table public.messages add column if not exists edited_at timestamptz;

create or replace function public.words_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Nothing about where it was said, by whom or when can change.
  new.id := old.id; new.user_id := old.user_id; new.created_at := old.created_at;
  if tg_table_name = 'comments' then
    new.post_id := old.post_id;
  else
    new.group_id := old.group_id; new.a := old.a; new.b := old.b;
  end if;
  -- The one other change: a reply lets go of what it answered when that is deleted, which
  -- the database does itself through the foreign key.
  new.reply_to := case when new.reply_to is null then null else old.reply_to end;
  if new.body is distinct from old.body then
    if old.created_at < now() - interval '15 minutes' then
      raise exception 'too late to edit' using errcode = 'P0001', hint = 'edits close 15 minutes after sending';
    end if;
    new.edited_at := now();
  else
    new.edited_at := old.edited_at;
  end if;
  return new;
end $$;

drop trigger if exists comments_edit_guard on public.comments;
create trigger comments_edit_guard before update on public.comments
  for each row execute function public.words_edit_guard();
drop trigger if exists messages_edit_guard on public.messages;
create trigger messages_edit_guard before update on public.messages
  for each row execute function public.words_edit_guard();

drop policy if exists "edit own comments" on public.comments;
create policy "edit own comments" on public.comments for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "edit own messages" on public.messages;
create policy "edit own messages" on public.messages for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ============================================================
-- v49 (private profile fields): a profile is for the people using Quota, and only the
-- parts of it that are meant to be seen. Safe to run on an existing project.
-- ============================================================

-- The anon key ships inside the app and the website on purpose, and RLS is what stands
-- behind it. Profiles were the one table it opened to anybody at all: "usernames are
-- public" had no role on it, so a visitor who never signed up could read every account,
-- birthday and time zone included. Now it is signed-in accounts only.
drop policy if exists "usernames are public" on public.profiles;
create policy "usernames are public" on public.profiles for select to authenticated
  using (username is not null or id = auth.uid());

-- And of a row they can see, only what the app shows about somebody: who they are, their
-- picture, their bio and which groups they put on their profile. A birthday, a gender, a
-- time zone and when somebody last opened the app are nobody else's. A policy picks rows,
-- not columns, so this is a column grant: the API serves only what is granted.
revoke select on public.profiles from anon, authenticated;
grant select (id, username, display_name, avatar_path, bio, shown_groups, created_at)
  on public.profiles to authenticated;

-- Your own row, all of it, which the app needs to know whether you have accepted the
-- terms and what time zone it last saw you in.
create or replace function public.my_profile() returns public.profiles
language sql stable security definer set search_path = public as $$
  select * from public.profiles where id = auth.uid();
$$;
revoke all on function public.my_profile() from public, anon, authenticated;
grant execute on function public.my_profile() to authenticated;

-- ============================================================
-- v50 (proof on Cloudflare R2): safe to run on an existing project. Deploy the `media`
-- function and redeploy `wheelday` before the app that uses them goes out; the order
-- against this block does not matter, since every column here is new and nullable.
--
-- Clips and pictures move off Supabase Storage to R2, where serving them costs nothing.
-- Both places are live while that happens: a row says which one holds its file, and a
-- row that says nothing is where every file always was. Nothing is deleted from Supabase
-- here or by the copy; that waits until everything is seen playing from R2.
--
--   video_store        'r2', or null / 'supabase' for the bucket called proof
--   legacy_video_path  where the file was in that bucket before it was copied across
--
-- Stories get the same pair for media_path.
-- ============================================================
alter table public.posts add column if not exists video_store text;
alter table public.posts add column if not exists legacy_video_path text;
alter table public.posts drop constraint if exists posts_video_store;
alter table public.posts add constraint posts_video_store
  check (video_store is null or video_store in ('supabase', 'r2'));
alter table public.stories add column if not exists media_store text;
alter table public.stories add column if not exists legacy_media_path text;
alter table public.stories drop constraint if exists stories_media_store;
alter table public.stories add constraint stories_media_store
  check (media_store is null or media_store in ('supabase', 'r2'));

-- Who is asking, as the API says. The edge functions and the copy script run as the
-- service role; everybody using the app is `authenticated`.
create or replace function public.via_service_role() returns boolean
language sql stable set search_path = public as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
                  nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role';
$$;

-- Moving a file is not editing a post. The copy to R2 has to point the row at the new
-- file and say where the old one was; anybody else still cannot move a file at all, so
-- what the group saw stays what it saw.
create or replace function public.post_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.id := old.id; new.user_id := old.user_id; new.group_id := old.group_id;
  new.metric := old.metric; new.amount := old.amount; new.day := old.day;
  new.created_at := old.created_at;
  new.challenge := old.challenge; new.spin_id := old.spin_id;
  if not public.via_service_role() then
    new.video_path := old.video_path; new.video_store := old.video_store;
    new.legacy_video_path := old.legacy_video_path;
  end if;
  return new;
end $$;

create or replace function public.story_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id    := old.user_id;
  new.kind       := old.kind;
  new.created_at := old.created_at;
  if not public.via_service_role() then
    new.media_path := old.media_path; new.media_store := old.media_store;
    new.legacy_media_path := old.legacy_media_path;
  end if;
  return new;
end $$;

-- Deleting your account lists your files so the app can remove them first. One on R2 is
-- removed through the media function rather than Storage, so it says which it is.
create or replace function public.my_files()
returns table (bucket text, path text)
language sql security definer stable set search_path = public as $$
  select case when video_store = 'r2' then 'r2' else 'proof' end, video_path
    from public.posts where user_id = auth.uid()
  union all
  select case when media_store = 'r2' then 'r2' else 'stories' end, media_path
    from public.stories where user_id = auth.uid() and media_path is not null;
$$;
revoke all on function public.my_files() from public, anon, authenticated;
grant execute on function public.my_files() to authenticated;

-- ============================================================
-- v51 (a record of agreeing): every time somebody agrees to the terms, guidelines and
-- privacy policy, a row that nobody can change or delete. Safe to run on an existing
-- project. No redeploy.
-- ============================================================

-- The profile's terms_accepted_at was the only record, and it was the wrong kind: written
-- with the phone's clock, overwritten by the next agreement, editable by the account it
-- was about, and gone with the account. None of that is proof of anything. This is.
--
-- One row per agreement, written by the database itself: its own clock, who it was by
-- (with their username and email as they were then, so the row still says who after the
-- account is gone), which version of the documents, a fingerprint of the exact wording the
-- app showed, how it came about (signing up, agreeing again after a change, or carried
-- over from before this existed), and the network address and browser it came from.
-- No foreign key to the account, on purpose: deleting an account leaves its agreements,
-- which the privacy policy says.
create table if not exists public.consents (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  username text,
  email text,
  terms_version text not null,
  documents text[] not null default array['terms', 'guidelines', 'privacy'],
  wording_sha256 text,
  method text not null check (method in ('signup', 'reaccept', 'backfill')),
  app_build text,
  ip text,
  user_agent text,
  accepted_at timestamptz not null default now()
);
create index if not exists consents_user on public.consents (user_id, accepted_at);
alter table public.consents enable row level security;

-- You can see your own; nobody can write one except through record_consent below, and
-- nothing — not the account, not the app, not a service key — can change or remove one.
drop policy if exists "see own agreements" on public.consents;
create policy "see own agreements" on public.consents for select to authenticated using (user_id = auth.uid());
revoke insert, update, delete, truncate on public.consents from anon, authenticated, service_role;
revoke select on public.consents from anon;

create or replace function public.consents_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'agreements are kept as they were written' using errcode = 'P0001';
end $$;
drop trigger if exists consents_append_only on public.consents;
create trigger consents_append_only before update or delete on public.consents
  for each row execute function public.consents_append_only();
drop trigger if exists consents_no_truncate on public.consents;
create trigger consents_no_truncate before truncate on public.consents
  for each statement execute function public.consents_append_only();

-- Agreeing. Who, when and where come from the request, not from the app, so a phone with
-- its clock wrong or an app that was tampered with cannot write somebody else's agreement
-- or a date it chose. The profile's columns follow it, so the app knows what was agreed.
create or replace function public.record_consent(p_version text, p_method text, p_sha256 text default null, p_build text default null)
returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  h json := nullif(current_setting('request.headers', true), '')::json;
  at timestamptz := now();
begin
  if uid is null then raise exception 'not signed in'; end if;
  if p_method not in ('signup', 'reaccept') then raise exception 'not a way of agreeing'; end if;
  insert into public.consents (user_id, username, email, terms_version, wording_sha256, method, app_build, ip, user_agent, accepted_at)
  select uid, p.username, u.email, left(p_version, 40), left(p_sha256, 64), p_method, left(p_build, 40),
         left(split_part(coalesce(h->>'x-forwarded-for', h->>'x-real-ip', ''), ',', 1), 64),
         left(h->>'user-agent', 400), at
    from (select 1) one
    left join public.profiles p on p.id = uid
    left join auth.users u on u.id = uid;
  update public.profiles set terms_accepted_at = at, terms_version = left(p_version, 40) where id = uid;
  return at;
end $$;
revoke all on function public.record_consent(text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_consent(text, text, text, text) to authenticated;

-- Everybody who agreed before this existed, from what the profile says, marked as carried
-- over so it is never mistaken for a record made at the time. Only once per account.
insert into public.consents (user_id, username, email, terms_version, method, accepted_at)
select p.id, p.username, u.email, coalesce(p.terms_version, 'unknown'), 'backfill', p.terms_accepted_at
  from public.profiles p left join auth.users u on u.id = p.id
 where p.terms_accepted_at is not null
   and not exists (select 1 from public.consents c where c.user_id = p.id);

-- Pulling it up: everything on record for somebody, newest first, by email or username,
-- whether or not the account still exists. In `private`, like the moderation views, so the
-- API never serves it. From the SQL editor:
--   select * from private.agreements where email = 'someone@example.com';
--   select * from private.agreements where username = 'someone';
drop view if exists private.agreements;
create view private.agreements as
  select c.accepted_at, c.username, c.email, c.terms_version, c.documents, c.method,
         c.ip, c.user_agent, c.app_build, c.wording_sha256, c.user_id,
         exists (select 1 from auth.users u where u.id = c.user_id) as account_exists, c.id
    from public.consents c
   order by c.accepted_at desc;

-- ============================================================
-- v52 (the agreements screen): every account and what it has agreed to, for moderators
-- only, so pulling up proof is a screen in the app rather than a query. Safe to run on an
-- existing project. No redeploy.
-- ============================================================

-- Whether the signed-in account is a moderator. The app asks this to decide whether to
-- show the screen at all; the screen's data is refused to anybody else regardless.
create or replace function public.am_moderator() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.moderators where user_id = auth.uid());
$$;
revoke all on function public.am_moderator() from public, anon, authenticated;
grant execute on function public.am_moderator() to authenticated;

-- One row per person: every account there is, and every account that is gone but agreed
-- to something while it existed. With their latest agreement and the whole history of
-- them, newest first. Email is in here, which is why nobody but a moderator gets it.
create or replace function public.admin_agreements()
returns table (user_id uuid, username text, display_name text, email text, joined timestamptz,
               account_exists boolean, last_version text, last_at timestamptz, last_method text,
               records int, history jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.moderators m where m.user_id = auth.uid()) then
    raise exception 'only a moderator can see this' using errcode = '42501';
  end if;
  return query
  with people as (
    select u.id from auth.users u
    union
    select c.user_id from public.consents c
  ), recs as (
    select c.user_id,
           count(*)::int as n,
           jsonb_agg(jsonb_build_object('at', c.accepted_at, 'version', c.terms_version, 'method', c.method,
             'ip', c.ip, 'device', c.user_agent, 'build', c.app_build, 'sha256', c.wording_sha256,
             'username', c.username, 'email', c.email) order by c.accepted_at desc) as h,
           (array_agg(c.terms_version order by c.accepted_at desc))[1] as v,
           max(c.accepted_at) as at,
           (array_agg(c.method order by c.accepted_at desc))[1] as how,
           (array_agg(c.username order by c.accepted_at desc))[1] as was_username,
           (array_agg(c.email order by c.accepted_at desc))[1] as was_email
      from public.consents c group by c.user_id
  )
  select p.id, coalesce(pr.username, r.was_username), pr.display_name, coalesce(u.email, r.was_email)::text,
         u.created_at, u.id is not null, r.v, r.at, r.how, coalesce(r.n, 0), coalesce(r.h, '[]'::jsonb)
    from people p
    left join auth.users u on u.id = p.id
    left join public.profiles pr on pr.id = p.id
    left join recs r on r.user_id = p.id
   order by u.created_at desc nulls last;
end $$;
revoke all on function public.admin_agreements() from public, anon, authenticated;
grant execute on function public.admin_agreements() to authenticated;

-- ============================================================
-- v53 (live numbers): posts and people, counted live, for a private page on the website
-- rather than a query. Safe to run on an existing project. No redeploy.
-- ============================================================

-- When each account last had the app open. One row per person, written by the app as it
-- loads and every couple of minutes while it is in front, so "active" means somebody
-- actually opened Quota, not merely that they have an account. Nobody reads this table
-- directly: no policies, no grants. Only the two functions below touch it.
create table if not exists public.last_seen (
  user_id uuid primary key references auth.users on delete cascade,
  at timestamptz not null default now()
);
alter table public.last_seen enable row level security;
revoke all on public.last_seen from public, anon, authenticated;

-- "I am here." At most one write a minute per person, however often it is called.
create or replace function public.seen() returns void
language sql volatile security definer set search_path = public as $$
  insert into public.last_seen (user_id, at)
  select auth.uid(), now() where auth.uid() is not null
  on conflict (user_id) do update set at = now() where last_seen.at < now() - interval '1 minute';
$$;
revoke all on function public.seen() from public, anon, authenticated;
grant execute on function public.seen() to authenticated;

-- The numbers, for the private numbers page on the website (site/n/). Counts only: no
-- names, no emails, nothing about anybody in particular, so the page needs no sign-in and
-- this is open to the public key; the page's address being unguessable is what keeps it
-- out of the way. "Today" starts at the viewer's own midnight, which the page sends;
-- anything that is not a time within the last day and a half is taken as the server's
-- midnight instead.
drop function if exists public.admin_stats(timestamptz);
create or replace function public.quota_numbers(p_since timestamptz default null)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare since timestamptz := p_since;
begin
  if since is null or since > now() or since < now() - interval '36 hours' then
    since := date_trunc('day', now());
  end if;
  return jsonb_build_object(
    'posts_total',    (select count(*) from public.posts),
    'posts_today',    (select count(*) from public.posts where created_at >= since),
    'posters_today',  (select count(distinct user_id) from public.posts where created_at >= since),
    'users_total',    (select count(*) from public.profiles),
    'users_new_today',(select count(*) from public.profiles where created_at >= since),
    'active_today',   (select count(*) from public.last_seen where at >= since),
    'active_now',     (select count(*) from public.last_seen where at >= now() - interval '5 minutes'),
    'at', now());
end $$;
revoke all on function public.quota_numbers(timestamptz) from public;
grant execute on function public.quota_numbers(timestamptz) to anon, authenticated;

-- ============================================================
-- v54 (mutual friends, and "Seen"): safe to run on an existing project. No redeploy.
-- ============================================================

-- Whether you let people see that you have read what they sent. On by default, and private:
-- the column is not in the grant v49 gives the app to read other people's profiles, so
-- nobody can tell who has turned it off. Your own row comes back through my_profile().
alter table public.profiles add column if not exists hide_seen boolean not null default false;

-- When you read a chat is the server's to say: "Seen" compares it with when a message was
-- sent, which the server stamps, and a phone whose clock is a few minutes out would
-- otherwise say a message was seen before it was sent, or not seen at all.
create or replace function public.chat_reads_stamp() returns trigger
language plpgsql as $$
begin
  new.seen_at := now();
  return new;
end $$;
drop trigger if exists chat_reads_stamp on public.chat_reads;
create trigger chat_reads_stamp before insert or update on public.chat_reads
  for each row execute function public.chat_reads_stamp();

-- The friends you have in common with each of some people: who they are, so a search
-- result or a profile can show their faces. Only friends you have yourself ever come back,
-- so nobody's friend list is any more open than it was: what you learn is which of your own
-- friends know them. At most 50 people at a time.
create or replace function public.mutual_friends(p_ids uuid[])
returns table (id uuid, friends uuid[])
language sql stable security definer set search_path = public as $$
  with mine as (
    select case when f.a = auth.uid() then f.b else f.a end as f
      from public.friendships f where auth.uid() in (f.a, f.b)),
  them as (select distinct x as id from unnest(p_ids[1:50]) x where x is not null and x <> auth.uid())
  select t.id, array_agg(m.f order by m.f)
    from them t
    join public.friendships fr on t.id in (fr.a, fr.b)
    join mine m on m.f = case when fr.a = t.id then fr.b else fr.a end
   group by t.id;
$$;
revoke all on function public.mutual_friends(uuid[]) from public, anon, authenticated;
grant execute on function public.mutual_friends(uuid[]) to authenticated;

-- Who else is in a chat and when they last read it, for "Seen" under your messages. Only a
-- chat you are in; only the people in it who let others see that; and nobody's at all if
-- you have turned it off yourself, the same trade every app with read receipts makes. A
-- person who has never opened the chat comes back with no time.
create or replace function public.chat_seen(p_chat text)
returns table (user_id uuid, seen_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  gid bigint;
  other uuid;
begin
  if me is null or exists (select 1 from public.profiles p where p.id = me and p.hide_seen) then return; end if;
  if p_chat ~ '^g:[0-9]{1,18}$' then
    gid := substring(p_chat from 3)::bigint;
    if not exists (select 1 from public.group_members gm where gm.group_id = gid and gm.user_id = me) then return; end if;
    return query
      select gm.user_id, r.seen_at
        from public.group_members gm
        join public.profiles p on p.id = gm.user_id and not p.hide_seen
        left join public.chat_reads r on r.user_id = gm.user_id and r.chat = p_chat
       where gm.group_id = gid and gm.user_id <> me;
  elsif p_chat ~ '^u:[0-9a-f-]{36}$' then
    other := substring(p_chat from 3)::uuid;
    if other = me then return; end if;
    -- Their side of the same conversation is keyed by you.
    return query
      select p.id, r.seen_at
        from public.profiles p
        left join public.chat_reads r on r.user_id = p.id and r.chat = 'u:' || me::text
       where p.id = other and not p.hide_seen;
  end if;
end $$;
revoke all on function public.chat_seen(text) from public, anon, authenticated;
grant execute on function public.chat_seen(text) to authenticated;

-- ============================================================
-- v55 (the walkthrough, once per account): safe to run on an existing project, and safe to
-- run twice. No redeploy. Run it before or after the app that reads it goes out, in either
-- order: until it is run, the app keeps deciding the way it did, on the phone alone.
-- ============================================================

-- When somebody was first shown the walkthrough. On the account rather than on the phone,
-- because the phone is the wrong place: somebody who joins from a link in Safari and then
-- opens the app they installed is on a phone that has never heard of them. Null means not
-- yet. Private the same way hide_seen is: not in the column grant v49 gives the app for
-- other people's profiles, so only your own row, through my_profile(), says it. Writing it
-- is an edit of your own row, which "edit own profile" already allows.
--
-- Everybody already here when this is run has been using Quota without it, so they are
-- counted as having seen it: the walkthrough is for people who are new. Only when the column
-- is being added, so running this a second time does not sweep up the accounts made since.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'profiles' and column_name = 'tour_seen_at') then
    alter table public.profiles add column tour_seen_at timestamptz;
    update public.profiles set tour_seen_at = now();
  end if;
end $$;

-- ============================================================
-- v56 (moderation from the app): safe to run on an existing project, and safe to run twice.
-- Deploy the `moderation` function and redeploy `notify`, `media` and `wheelday` after it.
-- MODERATION.md says how it is used.
--
-- A report hides what it is about at once, from everybody but whoever posted it and the
-- moderators. A moderator then keeps it up (it comes back, nothing else happens) or takes
-- it down (it stays out of sight for good, the poster gets a strike and an email). Three
-- strikes in six months, or one serious one, suspends the account: it can still sign in and
-- look, but cannot post, story, comment or message until a moderator lifts it.
--
-- Hidden is not removed. While a report waits, the post still counts for its owner's day
-- and streak; once it is taken down it counts for nothing, anywhere.
-- ============================================================

alter table public.posts    add column if not exists hidden_at timestamptz, add column if not exists removed_at timestamptz;
alter table public.stories  add column if not exists hidden_at timestamptz, add column if not exists removed_at timestamptz;
alter table public.comments add column if not exists hidden_at timestamptz, add column if not exists removed_at timestamptz;
alter table public.messages add column if not exists hidden_at timestamptz, add column if not exists removed_at timestamptz;

alter table public.profiles add column if not exists suspended_at timestamptz;
alter table public.profiles add column if not exists suspended_by uuid references public.profiles on delete set null;

alter table public.reports add column if not exists raw_reason text;
alter table public.reports add column if not exists polished_reason text;
alter table public.reports add column if not exists decided_by uuid references public.profiles on delete set null;
alter table public.reports add column if not exists strike_no int;
alter table public.reports add column if not exists suspended boolean not null default false;
alter table public.reports add column if not exists email_sent_at timestamptz;
alter table public.reports add column if not exists email_error text;
alter table public.reports drop constraint if exists reports_resolution;
alter table public.reports add constraint reports_resolution check (resolution is null or resolution in ('kept', 'removed'));
create index if not exists reports_open on public.reports (what, thing_id) where resolved_at is null;
create index if not exists reports_by_recent on public.reports (by_user, created_at desc);

-- A strike is one take-down. Only take-downs make them, and only the last 180 days count.
create table if not exists public.strikes (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles on delete cascade,
  report_id bigint references public.reports on delete set null,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles on delete set null
);
create index if not exists strikes_user on public.strikes (user_id, created_at desc);
alter table public.strikes enable row level security;
drop policy if exists "moderators read strikes" on public.strikes;
create policy "moderators read strikes" on public.strikes for select using ((select public.am_moderator()));

-- Whether an account is suspended. Security definer because suspended_at is not in the
-- column grant other people's profiles are read through (v49).
create or replace function public.is_suspended(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select suspended_at is not null from public.profiles where id = uid), false);
$$;
revoke all on function public.is_suspended(uuid) from public, anon, authenticated;
grant execute on function public.is_suspended(uuid) to authenticated;

-- Who is acting as a moderator right now. Set, for the rest of one transaction, by the
-- functions below and nothing else: there is no way to set it through the API. The guards
-- read it to decide whether hidden_at, removed_at and a suspension may change.
create or replace function public.moderating() returns boolean
language sql stable set search_path = public as $$
  select coalesce(current_setting('quota.moderating', true), '') = 'on' or public.via_service_role();
$$;

-- Your own post is yours to edit, but whether it is hidden or taken down is not.
create or replace function public.moderation_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if not public.moderating() then
    new.hidden_at := old.hidden_at; new.removed_at := old.removed_at;
  end if;
  return new;
end $$;
drop trigger if exists posts_moderation_guard on public.posts;
create trigger posts_moderation_guard before update on public.posts for each row execute function public.moderation_guard();
drop trigger if exists stories_moderation_guard on public.stories;
create trigger stories_moderation_guard before update on public.stories for each row execute function public.moderation_guard();
drop trigger if exists comments_moderation_guard on public.comments;
create trigger comments_moderation_guard before update on public.comments for each row execute function public.moderation_guard();
drop trigger if exists messages_moderation_guard on public.messages;
create trigger messages_moderation_guard before update on public.messages for each row execute function public.moderation_guard();
-- Nor is coming out of a suspension. Nor, for that matter, going into one.
create or replace function public.suspension_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if not public.moderating() then
    new.suspended_at := old.suspended_at; new.suspended_by := old.suspended_by;
  end if;
  return new;
end $$;
drop trigger if exists profiles_suspension_guard on public.profiles;
create trigger profiles_suspension_guard before update on public.profiles for each row execute function public.suspension_guard();
create or replace function public.suspension_insert_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if not public.moderating() then new.suspended_at := null; new.suspended_by := null; end if;
  return new;
end $$;
drop trigger if exists profiles_suspension_insert_guard on public.profiles;
create trigger profiles_suspension_insert_guard before insert on public.profiles for each row execute function public.suspension_insert_guard();

-- Who can see what. A hidden row is its owner's and the moderators' until somebody
-- decides; a removed row is the moderators' alone. Everything else is as it was.
-- Moderators reach a hidden or removed row because of what it is, not because they are in
-- the group: the rest of the group's rows stay the group's.
drop policy if exists "members see posts" on public.posts;
create policy "members see posts" on public.posts for select
  using ((removed_at is null and (hidden_at is null or user_id = auth.uid())
          and (user_id = auth.uid() or public.is_member(group_id) or (on_profile and public.can_see_user(user_id))))
      or ((hidden_at is not null or removed_at is not null) and (select public.am_moderator())));
drop policy if exists "see stories from people you know" on public.stories;
create policy "see stories from people you know" on public.stories for select
  using ((removed_at is null and (hidden_at is null or user_id = auth.uid())
          and public.can_see_user(user_id) and created_at > now() - interval '24 hours')
      or ((hidden_at is not null or removed_at is not null) and (select public.am_moderator())));
drop policy if exists "members see comments" on public.comments;
create policy "members see comments" on public.comments for select
  using ((removed_at is null and (hidden_at is null or user_id = auth.uid())
          and public.is_member((select posts.group_id from public.posts where posts.id = comments.post_id)))
      or ((hidden_at is not null or removed_at is not null) and (select public.am_moderator())));
drop policy if exists "read the chats you are in" on public.messages;
create policy "read the chats you are in" on public.messages for select
  using ((removed_at is null and (hidden_at is null or user_id = auth.uid())
          and ((group_id is not null and public.is_member(group_id)) or (a is not null and auth.uid() in (a, b))))
      or ((hidden_at is not null or removed_at is not null) and (select public.am_moderator())));

-- A suspended account makes nothing new. In the policies, not just the app.
drop policy if exists "members post" on public.posts;
create policy "members post" on public.posts for insert
  with check (user_id = auth.uid() and public.is_member(group_id) and not public.is_suspended(auth.uid())
    and (spin_id is null or exists (select 1 from public.spins s where s.id = posts.spin_id and s.user_id = auth.uid())));
drop policy if exists "post your own stories" on public.stories;
create policy "post your own stories" on public.stories for insert
  with check (user_id = auth.uid() and not public.is_suspended(auth.uid()));
drop policy if exists "members comment" on public.comments;
create policy "members comment" on public.comments for insert
  with check (user_id = auth.uid() and not public.is_suspended(auth.uid())
    and public.is_member((select posts.group_id from public.posts where posts.id = comments.post_id)));
drop policy if exists "say something where you can read" on public.messages;
create policy "say something where you can read" on public.messages for insert
  with check (user_id = auth.uid() and not public.is_suspended(auth.uid())
    and ((group_id is not null and public.is_member(group_id))
      or (a is not null and (auth.uid() = a or auth.uid() = b) and public.are_friends(a, b))));

-- Files still in Supabase Storage (proof from before R2) are watched by moderators too.
drop policy if exists "moderators watch reported files" on storage.objects;
create policy "moderators watch reported files" on storage.objects for select
  using (bucket_id in ('proof', 'stories') and (select public.am_moderator()));

-- Moderators read reports. Nobody else does, still.
drop policy if exists "moderators read reports" on public.reports;
create policy "moderators read reports" on public.reports for select using ((select public.am_moderator()));

-- Ten reports a day is plenty for anybody acting in good faith, and a ceiling on how much
-- one person can hide by reporting it.
create or replace function public.report_limit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.reports where by_user = new.by_user and created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You''ve sent a lot of reports today. Try again tomorrow, or write to safety@hitquota.app.'
      using errcode = 'P0001', hint = 'report_limit';
  end if;
  return new;
end $$;
drop trigger if exists reports_limit on public.reports;
create trigger reports_limit before insert on public.reports for each row execute function public.report_limit();

-- A report hides what it is about, straight away. Only something the reporter could
-- actually see, and only if it belongs to whoever they say it does: the id in a report is
-- the reporter's word, and a report must not be a way to hide anybody's post by number.
create or replace function public.report_hide() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.what = 'user' or new.thing_id is null then return new; end if;
  perform set_config('quota.moderating', 'on', true);
  if new.what = 'post' then
    update public.posts p set hidden_at = coalesce(p.hidden_at, now())
     where p.id = new.thing_id and p.user_id = new.user_id and p.removed_at is null
       and (public.is_member(p.group_id) or (p.on_profile and public.can_see_user(p.user_id)));
  elsif new.what = 'story' then
    update public.stories s set hidden_at = coalesce(s.hidden_at, now())
     where s.id = new.thing_id and s.user_id = new.user_id and s.removed_at is null and public.can_see_story(s.id);
  elsif new.what = 'comment' then
    update public.comments c set hidden_at = coalesce(c.hidden_at, now())
     where c.id = new.thing_id and c.user_id = new.user_id and c.removed_at is null and public.can_see_comment(c.id);
  elsif new.what = 'message' then
    update public.messages m set hidden_at = coalesce(m.hidden_at, now())
     where m.id = new.thing_id and m.user_id = new.user_id and m.removed_at is null and public.can_see_message(m.id);
  end if;
  perform set_config('quota.moderating', 'off', true);
  return new;
end $$;
drop trigger if exists reports_hide on public.reports;
create trigger reports_hide after insert on public.reports for each row execute function public.report_hide();
-- Trigger functions are not something to call over the API. A trigger still fires whatever
-- the grants say: EXECUTE is checked when the trigger is made, not each time it runs.
revoke all on function public.report_hide() from public, anon, authenticated;
revoke all on function public.report_limit() from public, anon, authenticated;
revoke all on function public.moderation_guard() from public, anon, authenticated;
revoke all on function public.suspension_guard() from public, anon, authenticated;
revoke all on function public.suspension_insert_guard() from public, anon, authenticated;

-- Active strikes: the last 180 days.
create or replace function public.active_strikes(uid uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.strikes where user_id = uid and created_at > now() - interval '180 days';
$$;
revoke all on function public.active_strikes(uuid) from public, anon, authenticated;

-- What a strike leads to. Kept apart so the rule is one place, and testable on its own:
-- the first is a warning, the second a final warning, the third suspends. Serious skips
-- the count. A self-harm report never strikes anybody.
create or replace function public.strike_outcome(prior int, serious boolean, self_harm boolean,
  out strike boolean, out strike_no int, out suspend boolean)
language sql immutable as $$
  select not self_harm,
         case when self_harm then null else prior + 1 end,
         (not self_harm) and (serious or prior + 1 >= 3);
$$;
revoke all on function public.strike_outcome(int, boolean, boolean) from public, anon, authenticated;
alter function public.strike_outcome(int, boolean, boolean) set search_path = public;

-- The row a report is about, as a moderator needs it: who made it, where, when, and what it
-- said or showed. Reads the live row if it is still there and falls back on what the report
-- kept, because a deleted post is still a report.
create or replace function public.report_thing(r public.reports) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if r.what = 'post' then
    select jsonb_build_object('owner', p.user_id, 'group_id', p.group_id, 'posted_at', p.created_at,
             'caption', p.caption, 'metric', p.metric, 'amount', p.amount, 'challenge', p.challenge,
             'path', p.video_path, 'store', p.video_store, 'hidden_at', p.hidden_at, 'removed_at', p.removed_at)
      into out from public.posts p where p.id = r.thing_id;
  elsif r.what = 'story' then
    select jsonb_build_object('owner', s.user_id, 'group_id', null, 'posted_at', s.created_at, 'caption', coalesce(s.body, ''),
             'kind', s.kind, 'path', s.media_path, 'store', s.media_store, 'hidden_at', s.hidden_at, 'removed_at', s.removed_at)
      into out from public.stories s where s.id = r.thing_id;
  elsif r.what = 'comment' then
    select jsonb_build_object('owner', c.user_id, 'group_id', p.group_id, 'posted_at', c.created_at, 'caption', c.body,
             'post_id', c.post_id, 'hidden_at', c.hidden_at, 'removed_at', c.removed_at)
      into out from public.comments c left join public.posts p on p.id = c.post_id where c.id = r.thing_id;
  elsif r.what = 'message' then
    select jsonb_build_object('owner', m.user_id, 'group_id', m.group_id, 'posted_at', m.created_at, 'caption', m.body,
             'hidden_at', m.hidden_at, 'removed_at', m.removed_at)
      into out from public.messages m where m.id = r.thing_id;
  end if;
  return coalesce(out, jsonb_build_object('owner', r.user_id, 'group_id', r.group_id, 'posted_at', null,
    'caption', r.body, 'path', r.media_path, 'gone', r.what <> 'user'));
end $$;
revoke all on function public.report_thing(public.reports) from public, anon, authenticated;

-- What the Reports screen draws: one card per thing, with every open report on it folded in.
-- Names, never emails. 'open' is oldest first, 'done' newest first.
create or replace function public.mod_reports(status text default 'open') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if not public.am_moderator() then
    raise exception 'only a moderator can see this' using errcode = '42501';
  end if;
  with base as (
    select r.*, r.what || ':' || coalesce(r.thing_id::text, r.user_id::text) as k, public.report_thing(r) as t
      from public.reports r
     where case when status = 'done' then r.resolved_at is not null else r.resolved_at is null end
  ), grouped as (
    select b.k,
           case when status = 'done' then b.resolved_at else null end as decided_at,
           (array_agg(b.id order by b.created_at))[1] as id,
           count(*)::int as n,
           min(b.created_at) as first_at,
           jsonb_agg(jsonb_build_object('id', b.id, 'reason', b.reason, 'details', b.details, 'at', b.created_at,
             'name', coalesce(nullif(rp.display_name, ''), rp.username), 'username', rp.username) order by b.created_at) as reporters
      from base b left join public.profiles rp on rp.id = b.by_user
     group by b.k, case when status = 'done' then b.resolved_at else null end
  ), cards as (
    select g.*, r.what, r.thing_id, r.reason, r.details, r.body, r.media_path, r.resolution, r.resolved_at,
           r.polished_reason, r.strike_no, r.suspended as did_suspend, r.email_sent_at, r.email_error,
           r.t, coalesce((r.t->>'owner')::uuid, r.user_id) as owner,
           coalesce((r.t->>'group_id')::bigint, r.group_id) as gid, r.decided_by
      from grouped g join base r on r.id = g.id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'what', c.what, 'thing_id', c.thing_id, 'reason', c.reason, 'details', c.details,
           'body', c.body, 'n', c.n, 'reported_at', c.first_at, 'reporters', c.reporters,
           'poster_id', c.owner, 'poster_name', coalesce(nullif(po.display_name, ''), po.username),
           'poster_username', po.username, 'poster_avatar', po.avatar_path,
           'group_id', c.gid, 'group_name', gr.name,
           'posted_at', c.t->'posted_at', 'caption', coalesce(c.t->>'caption', c.body), 'metric', c.t->>'metric',
           'amount', c.t->'amount', 'challenge', c.t->>'challenge', 'kind', c.t->>'kind', 'post_id', c.t->'post_id',
           'path', coalesce(c.t->>'path', c.media_path), 'store', c.t->>'store', 'gone', coalesce((c.t->>'gone')::boolean, false),
           'hidden', c.t->>'hidden_at' is not null, 'removed', c.t->>'removed_at' is not null,
           'strikes', public.active_strikes(c.owner), 'suspended', po.suspended_at is not null,
           'resolution', c.resolution, 'resolved_at', c.resolved_at,
           'decided_by_name', coalesce(nullif(dp.display_name, ''), dp.username),
           'polished_reason', c.polished_reason, 'strike_no', c.strike_no, 'did_suspend', c.did_suspend,
           'email_sent_at', c.email_sent_at, 'email_error', c.email_error)
         order by c.sort), '[]'::jsonb)
    into out
    from (select cards.*, case when status = 'done' then -extract(epoch from cards.resolved_at)
                               else extract(epoch from cards.first_at) end as sort
            from cards order by sort limit 200) c
    left join public.profiles po on po.id = c.owner
    left join public.profiles dp on dp.id = c.decided_by
    left join public.groups gr on gr.id = c.gid;
  return out;
end $$;
revoke all on function public.mod_reports(text) from public, anon, authenticated;
grant execute on function public.mod_reports(text) to authenticated;

-- How many things are waiting, for the badge. Zero for anybody who is not a moderator.
create or replace function public.mod_open_count() returns int
language sql stable security definer set search_path = public as $$
  select case when public.am_moderator()
    then (select count(distinct what || ':' || coalesce(thing_id::text, user_id::text))::int
            from public.reports where resolved_at is null)
    else 0 end;
$$;
revoke all on function public.mod_open_count() from public, anon, authenticated;
grant execute on function public.mod_open_count() to authenticated;

-- The other moderators, by name, for "Only you and Justin can see this".
create or replace function public.mod_names() returns text[]
language sql stable security definer set search_path = public as $$
  select case when public.am_moderator() then coalesce(array_agg(coalesce(nullif(p.display_name, ''), p.username) order by p.created_at), '{}')
    else '{}' end
    from public.moderators m join public.profiles p on p.id = m.user_id where m.user_id <> auth.uid();
$$;
revoke all on function public.mod_names() from public, anon, authenticated;
grant execute on function public.mod_names() to authenticated;

-- The decision, all of it in one transaction: every open report on the same thing closes
-- together, the thing comes back or goes for good, the strike and any suspension are
-- written, and who decided is recorded. Returns what the email needs.
create or replace function public.moderate_report(p_report_id bigint, p_decision text, p_raw text default null,
  p_polished text default null, p_serious boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.reports;
  t jsonb;
  owner uuid;
  gname text;
  self_harm boolean;
  v_strike boolean := false;
  v_no int;
  v_suspend boolean := false;
  prior int;
  -- The real time, not the transaction's: two decisions on one thing are two rows in Done.
  v_now timestamptz := clock_timestamp();
  ids bigint[];
  reporters uuid[];
  sid bigint;
begin
  if not public.am_moderator() then raise exception 'only a moderator can do this' using errcode = '42501'; end if;
  if p_decision not in ('kept', 'removed') then raise exception 'decision must be kept or removed'; end if;
  select * into r from public.reports where id = p_report_id for update;
  if not found then raise exception 'no such report'; end if;
  if r.resolved_at is not null then raise exception 'that report has already been decided' using errcode = 'P0001', hint = 'decided'; end if;

  t := public.report_thing(r);
  owner := coalesce((t->>'owner')::uuid, r.user_id);
  select name into gname from public.groups where id = coalesce((t->>'group_id')::bigint, r.group_id);
  self_harm := r.reason = 'self_harm';

  -- Every open report on the same thing, decided once.
  select array_agg(id), array_agg(distinct by_user) into ids, reporters
    from public.reports
   where resolved_at is null and what = r.what
     and (case when r.what = 'user' then thing_id is null and user_id = r.user_id else thing_id = r.thing_id end);

  perform set_config('quota.moderating', 'on', true);
  if r.thing_id is not null then
    if p_decision = 'kept' then
      if r.what = 'post' then update public.posts set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'story' then update public.stories set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'comment' then update public.comments set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'message' then update public.messages set hidden_at = null where id = r.thing_id and removed_at is null;
      end if;
    else
      if r.what = 'post' then update public.posts set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'story' then update public.stories set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'comment' then update public.comments set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'message' then update public.messages set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      end if;
    end if;
  end if;

  if p_decision = 'removed' then
    prior := public.active_strikes(owner);
    select x.strike, x.strike_no, x.suspend into v_strike, v_no, v_suspend
      from public.strike_outcome(prior, coalesce(p_serious, false), self_harm) x;
    if v_strike then
      insert into public.strikes (user_id, report_id, created_by) values (owner, r.id, auth.uid()) returning id into sid;
    end if;
    if v_suspend then
      update public.profiles set suspended_at = coalesce(suspended_at, now()), suspended_by = auth.uid() where id = owner;
    end if;
  end if;

  update public.reports
     set resolved_at = v_now, resolution = p_decision, decided_by = auth.uid(),
         raw_reason = case when p_decision = 'removed' then nullif(trim(coalesce(p_raw, '')), '') end,
         polished_reason = case when p_decision = 'removed' then nullif(trim(coalesce(p_polished, '')), '') end,
         strike_no = v_no,
         suspended = v_suspend
   where id = any (ids);
  perform set_config('quota.moderating', 'off', true);

  return jsonb_build_object('report_id', r.id, 'report_ids', to_jsonb(ids), 'decision', p_decision,
    'what', r.what, 'thing_id', r.thing_id, 'poster_id', owner, 'group_name', gname,
    'posted_at', t->'posted_at', 'self_harm', self_harm,
    'strike_no', v_no, 'suspended', v_suspend,
    'reporters', to_jsonb(reporters));
end $$;
revoke all on function public.moderate_report(bigint, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.moderate_report(bigint, text, text, text, boolean) to authenticated;

create or replace function public.lift_suspension(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.am_moderator() then raise exception 'only a moderator can do this' using errcode = '42501'; end if;
  perform set_config('quota.moderating', 'on', true);
  update public.profiles set suspended_at = null, suspended_by = null where id = p_user;
  perform set_config('quota.moderating', 'off', true);
end $$;
revoke all on function public.lift_suspension(uuid) from public, anon, authenticated;
grant execute on function public.lift_suspension(uuid) to authenticated;

-- A post waiting on a decision is hidden from the group, but it still counts for its owner's
-- day and streak, and the group counts days too. So the group gets the numbers and nothing
-- else: no file, no caption, only what the totals are made of.
drop function if exists public.held_posts();
create or replace function public.held_posts()
returns table (id bigint, group_id bigint, user_id uuid, day date, metric text, amount int, spin_id bigint, challenge text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select p.id, p.group_id, p.user_id, p.day, p.metric, p.amount, p.spin_id, p.challenge, p.created_at
    from public.posts p
   where p.hidden_at is not null and p.removed_at is null and p.user_id <> auth.uid() and public.is_member(p.group_id);
$$;
revoke all on function public.held_posts() from public, anon, authenticated;
grant execute on function public.held_posts() to authenticated;

-- Taken down counts for nothing: not the evening reminder, not a challenge's days, not the
-- numbers page. These are the same functions as before with that one line added.
create or replace function public.challenge_day_count(p_spin bigint, p_today date)
returns int language sql stable set search_path = public as $$
  with s as (
    select sp.id, sp.user_id, sp.cycle, w.every_days, w.starts_on, g.quotas
      from public.spins sp
      join public.wheels w on w.id = sp.wheel_id
      join public.groups g on g.id = w.group_id
     where sp.id = p_spin
  ), span as (
    select s.*, (s.starts_on + (s.cycle * s.every_days))::date as c0,
                least((s.starts_on + ((s.cycle + 1) * s.every_days - 1))::date, p_today) as c1
      from s
  ), d as (
    select span.*, gs::date as day
      from span, lateral generate_series(span.c0, span.c1, interval '1 day') gs
     where span.c1 >= span.c0
  )
  select count(*)::int from d
   where jsonb_array_length(coalesce(d.quotas, '[]'::jsonb)) > 0
     and not exists (
       select 1 from jsonb_array_elements(d.quotas) q
        where coalesce((
                select sum(po.amount) from public.posts po
                 where po.spin_id = d.id and po.user_id = d.user_id and po.day = d.day
                   and po.metric = q->>'metric' and po.removed_at is null
                   and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
              ), 0) < (q->>'target')::numeric);
$$;
revoke all on function public.challenge_day_count(bigint, date) from public, anon, authenticated;

create or replace function public.notices_due_now()
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (now() at time zone zone)::date as day,
           extract(hour from (now() at time zone zone))::int as hr
      from folk
  ), plan as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           (w.created_at < now() - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), short as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname,
           q->>'metric' as metric,
           ((q->>'target')::numeric - coalesce((
              select sum(po.amount) from public.posts po
               where po.group_id = g.id and po.user_id = pl.id and po.day = pl.day
                 and po.metric = q->>'metric' and po.removed_at is null
                 and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
            ), 0))::bigint as owed
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q
     where (g.active_days is null or array_length(g.active_days, 1) is null
            or extract(dow from pl.day)::int = any (g.active_days))
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from short where owed > 0 group by uid, day
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed
    union all
    select id, day, 'open'::text, 24 - slot from plan where hr = slot and not lapsed
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.lc and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           b.line, c.done, c.needs, c.wname
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), p.gname, ''), coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;
revoke all on function public.notices_due_now() from public, anon, authenticated;
grant execute on function public.notices_due_now() to service_role;

create or replace function public.quota_numbers(p_since timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare since timestamptz := p_since;
begin
  if since is null or since > now() or since < now() - interval '36 hours' then
    since := date_trunc('day', now());
  end if;
  return jsonb_build_object(
    'posts_total',    (select count(*) from public.posts where removed_at is null),
    'posts_today',    (select count(*) from public.posts where created_at >= since and removed_at is null),
    'posters_today',  (select count(distinct user_id) from public.posts where created_at >= since and removed_at is null),
    'users_total',    (select count(*) from public.profiles),
    'users_new_today',(select count(*) from public.profiles where created_at >= since),
    'active_today',   (select count(*) from public.last_seen where at >= since),
    'active_now',     (select count(*) from public.last_seen where at >= now() - interval '5 minutes'),
    'at', now());
end $$;
revoke all on function public.quota_numbers(timestamptz) from public;
grant execute on function public.quota_numbers(timestamptz) to anon, authenticated;

-- The dashboard view, unchanged, recreated here so it is known to still build on top of the
-- new columns. Settings → Reports in the app is the way in now; this stays for the SQL editor.
drop view if exists private.open_reports;
create view private.open_reports as
  select r.id, now() - r.created_at as waiting, r.what, r.reason, r.details,
         who.username as reported, who.email as reported_email, r.user_id as reported_id,
         r.body, r.media_path, r.thing_id, g.name as group_name,
         by_.username as reported_by, r.created_at
    from public.reports r
    left join private.people who on who.id = r.user_id
    left join private.people by_ on by_.id = r.by_user
    left join public.groups g on g.id = r.group_id
   where r.resolved_at is null
   order by r.created_at;

-- ============================================================
-- v57 (moderation, three follow-ups): safe to run on an existing project, and safe to run
-- twice. Redeploy `moderation` after it (the email dates).
--
-- A moderator has a name of their own, which is what the Reports screen calls them: "Only
-- you and Justin can see this", and who decided something on Done. A display name is
-- whatever somebody picked for their posts, which is not the same thing.
--
-- And something under review can't be deleted by whoever posted it until it is decided: a
-- report has to be judged on what was posted, and a delete was a way to make the evidence
-- go away. Decided either way, the usual rules are back.
-- ============================================================

alter table public.moderators add column if not exists name text;
update public.moderators m set name = 'Ari'
  from public.profiles p where p.id = m.user_id and p.username = 'amarants' and m.name is distinct from 'Ari';
update public.moderators m set name = 'Justin'
  from public.profiles p where p.id = m.user_id and p.username = 'jsmith' and m.name is distinct from 'Justin';

create or replace function public.mod_names() returns text[]
language sql stable security definer set search_path = public as $$
  select case when public.am_moderator()
    then coalesce(array_agg(coalesce(nullif(m.name, ''), nullif(p.display_name, ''), p.username) order by p.created_at), '{}')
    else '{}' end
    from public.moderators m join public.profiles p on p.id = m.user_id where m.user_id <> auth.uid();
$$;
revoke all on function public.mod_names() from public, anon, authenticated;
grant execute on function public.mod_names() to authenticated;

create or replace function public.mod_reports(status text default 'open') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if not public.am_moderator() then
    raise exception 'only a moderator can see this' using errcode = '42501';
  end if;
  with base as (
    select r.*, r.what || ':' || coalesce(r.thing_id::text, r.user_id::text) as k, public.report_thing(r) as t
      from public.reports r
     where case when status = 'done' then r.resolved_at is not null else r.resolved_at is null end
  ), grouped as (
    select b.k,
           case when status = 'done' then b.resolved_at else null end as decided_at,
           (array_agg(b.id order by b.created_at))[1] as id,
           count(*)::int as n,
           min(b.created_at) as first_at,
           jsonb_agg(jsonb_build_object('id', b.id, 'reason', b.reason, 'details', b.details, 'at', b.created_at,
             'name', coalesce(nullif(rp.display_name, ''), rp.username), 'username', rp.username) order by b.created_at) as reporters
      from base b left join public.profiles rp on rp.id = b.by_user
     group by b.k, case when status = 'done' then b.resolved_at else null end
  ), cards as (
    select g.*, r.what, r.thing_id, r.reason, r.details, r.body, r.media_path, r.resolution, r.resolved_at,
           r.polished_reason, r.strike_no, r.suspended as did_suspend, r.email_sent_at, r.email_error,
           r.t, coalesce((r.t->>'owner')::uuid, r.user_id) as owner,
           coalesce((r.t->>'group_id')::bigint, r.group_id) as gid, r.decided_by
      from grouped g join base r on r.id = g.id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'what', c.what, 'thing_id', c.thing_id, 'reason', c.reason, 'details', c.details,
           'body', c.body, 'n', c.n, 'reported_at', c.first_at, 'reporters', c.reporters,
           'poster_id', c.owner, 'poster_name', coalesce(nullif(po.display_name, ''), po.username),
           'poster_username', po.username, 'poster_avatar', po.avatar_path,
           'group_id', c.gid, 'group_name', gr.name,
           'posted_at', c.t->'posted_at', 'caption', coalesce(c.t->>'caption', c.body), 'metric', c.t->>'metric',
           'amount', c.t->'amount', 'challenge', c.t->>'challenge', 'kind', c.t->>'kind', 'post_id', c.t->'post_id',
           'path', coalesce(c.t->>'path', c.media_path), 'store', c.t->>'store', 'gone', coalesce((c.t->>'gone')::boolean, false),
           'hidden', c.t->>'hidden_at' is not null, 'removed', c.t->>'removed_at' is not null,
           'strikes', public.active_strikes(c.owner), 'suspended', po.suspended_at is not null,
           'resolution', c.resolution, 'resolved_at', c.resolved_at,
           'decided_by_name', coalesce(nullif(dm.name, ''), nullif(dp.display_name, ''), dp.username),
           'polished_reason', c.polished_reason, 'strike_no', c.strike_no, 'did_suspend', c.did_suspend,
           'email_sent_at', c.email_sent_at, 'email_error', c.email_error)
         order by c.sort), '[]'::jsonb)
    into out
    from (select cards.*, case when status = 'done' then -extract(epoch from cards.resolved_at)
                               else extract(epoch from cards.first_at) end as sort
            from cards order by sort limit 200) c
    left join public.profiles po on po.id = c.owner
    left join public.profiles dp on dp.id = c.decided_by
    left join public.moderators dm on dm.user_id = c.decided_by
    left join public.groups gr on gr.id = c.gid;
  return out;
end $$;
revoke all on function public.mod_reports(text) from public, anon, authenticated;
grant execute on function public.mod_reports(text) to authenticated;

-- Whether something has a report still waiting on it. Security definer because nobody but a
-- moderator can read reports; the answer is only ever yes or no.
create or replace function public.under_review(p_what text, p_id bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.reports r where r.what = p_what and r.thing_id = p_id and r.resolved_at is null);
$$;
revoke all on function public.under_review(text, bigint) from public, anon, authenticated;
grant execute on function public.under_review(text, bigint) to authenticated;

-- The delete policies, each with the one condition added. hidden_at is checked first so the
-- report lookup only runs for the rare row that is hidden at all.
drop policy if exists "delete own posts" on public.posts;
create policy "delete own posts" on public.posts for delete
  using (user_id = auth.uid() and not (hidden_at is not null and public.under_review('post', id)));
drop policy if exists "the group's maker removes posts" on public.posts;
create policy "the group's maker removes posts" on public.posts for delete
  using (exists (select 1 from public.groups g where g.id = posts.group_id and g.created_by = auth.uid())
    and not (hidden_at is not null and public.under_review('post', id)));
drop policy if exists "take down your own story" on public.stories;
create policy "take down your own story" on public.stories for delete
  using (user_id = auth.uid() and not (hidden_at is not null and public.under_review('story', id)));
drop policy if exists "delete own comments" on public.comments;
create policy "delete own comments" on public.comments for delete
  using (user_id = auth.uid() and not (hidden_at is not null and public.under_review('comment', id)));
drop policy if exists "take back your own message" on public.messages;
create policy "take back your own message" on public.messages for delete
  using (user_id = auth.uid() and not (hidden_at is not null and public.under_review('message', id)));

-- ============================================================
-- v58 (a report outlives what it is about): safe to run on an existing project, and safe to
-- run twice. Redeploy `moderation` after it.
--
-- Deleting a post deletes the comments under it, and a reply goes with the comment it
-- answers. That is left as it is. A report has no key to what it is about, so it is never
-- deleted along with it: it stays open, and the Reports screen shows the copy it saved.
-- Taking it down still strikes, emails and thanks the reporter; there is just no row left
-- to remove.
--
-- So the copy has to be worth keeping. It used to be whatever the reporter's app said was
-- on screen; now the database takes it from the row itself as the report goes in, when the
-- row is there and belongs to whoever is being reported.
-- ============================================================

alter table public.reports add column if not exists media_store text;
alter table public.reports add column if not exists thing_posted_at timestamptz;

create or replace function public.report_snapshot() returns trigger
language plpgsql security definer set search_path = public as $$
declare t record;
begin
  if new.what = 'user' or new.thing_id is null then return new; end if;
  if new.what = 'post' then
    select p.user_id, p.group_id, p.created_at, p.caption as body, p.video_path as path, p.video_store as store
      into t from public.posts p where p.id = new.thing_id;
  elsif new.what = 'story' then
    select s.user_id, null::bigint as group_id, s.created_at, coalesce(s.body, '') as body, s.media_path as path, s.media_store as store
      into t from public.stories s where s.id = new.thing_id;
  elsif new.what = 'comment' then
    select c.user_id, p.group_id, c.created_at, c.body, null::text as path, null::text as store
      into t from public.comments c left join public.posts p on p.id = c.post_id where c.id = new.thing_id;
  elsif new.what = 'message' then
    select m.user_id, m.group_id, m.created_at, m.body, null::text as path, null::text as store
      into t from public.messages m where m.id = new.thing_id;
  end if;
  if t.user_id is not null and t.user_id = new.user_id then
    new.body := left(coalesce(t.body, ''), 1000);
    new.media_path := t.path;
    new.media_store := t.store;
    new.thing_posted_at := t.created_at;
    new.group_id := coalesce(t.group_id, new.group_id);
  end if;
  return new;
end $$;
drop trigger if exists reports_snapshot on public.reports;
create trigger reports_snapshot before insert on public.reports for each row execute function public.report_snapshot();
revoke all on function public.report_snapshot() from public, anon, authenticated;

create or replace function public.report_thing(r public.reports) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if r.what = 'post' then
    select jsonb_build_object('owner', p.user_id, 'group_id', p.group_id, 'posted_at', p.created_at,
             'caption', p.caption, 'metric', p.metric, 'amount', p.amount, 'challenge', p.challenge,
             'path', p.video_path, 'store', p.video_store, 'hidden_at', p.hidden_at, 'removed_at', p.removed_at)
      into out from public.posts p where p.id = r.thing_id;
  elsif r.what = 'story' then
    select jsonb_build_object('owner', s.user_id, 'group_id', null, 'posted_at', s.created_at, 'caption', coalesce(s.body, ''),
             'kind', s.kind, 'path', s.media_path, 'store', s.media_store, 'hidden_at', s.hidden_at, 'removed_at', s.removed_at)
      into out from public.stories s where s.id = r.thing_id;
  elsif r.what = 'comment' then
    select jsonb_build_object('owner', c.user_id, 'group_id', p.group_id, 'posted_at', c.created_at, 'caption', c.body,
             'post_id', c.post_id, 'hidden_at', c.hidden_at, 'removed_at', c.removed_at)
      into out from public.comments c left join public.posts p on p.id = c.post_id where c.id = r.thing_id;
  elsif r.what = 'message' then
    select jsonb_build_object('owner', m.user_id, 'group_id', m.group_id, 'posted_at', m.created_at, 'caption', m.body,
             'hidden_at', m.hidden_at, 'removed_at', m.removed_at)
      into out from public.messages m where m.id = r.thing_id;
  end if;
  -- Gone (deleted, or taken with the post it was under): the copy the report saved.
  return coalesce(out, jsonb_build_object('owner', r.user_id, 'group_id', r.group_id, 'posted_at', r.thing_posted_at,
    'caption', r.body, 'path', r.media_path, 'store', r.media_store, 'gone', r.what <> 'user'));
end $$;
revoke all on function public.report_thing(public.reports) from public, anon, authenticated;

-- ============================================================
-- v59 (a report outlives its reporter too): safe to run on an existing project, and safe to
-- run twice. No redeploy needed.
--
-- Deleting an account used to delete the reports it had filed. Whatever they were about
-- stayed hidden from its group, with no card left for anybody to decide. Now the report keeps
-- going without a reporter: by_user is let go of rather than taking the report with it,
-- Reports says "Reporter deleted their account" where the name would be, and the decision
-- thanks nobody. Filing still needs a live account (the insert policy is unchanged: by_user
-- has to be you), so the ten-a-day limit counts exactly what it counted before.
-- ============================================================

alter table public.reports alter column by_user drop not null;
alter table public.reports drop constraint if exists reports_by_user_fkey;
alter table public.reports add constraint reports_by_user_fkey
  foreign key (by_user) references public.profiles on delete set null;

create or replace function public.moderate_report(p_report_id bigint, p_decision text, p_raw text default null,
  p_polished text default null, p_serious boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.reports;
  t jsonb;
  owner uuid;
  gname text;
  self_harm boolean;
  v_strike boolean := false;
  v_no int;
  v_suspend boolean := false;
  prior int;
  -- The real time, not the transaction's: two decisions on one thing are two rows in Done.
  v_now timestamptz := clock_timestamp();
  ids bigint[];
  reporters uuid[];
  sid bigint;
begin
  if not public.am_moderator() then raise exception 'only a moderator can do this' using errcode = '42501'; end if;
  if p_decision not in ('kept', 'removed') then raise exception 'decision must be kept or removed'; end if;
  select * into r from public.reports where id = p_report_id for update;
  if not found then raise exception 'no such report'; end if;
  if r.resolved_at is not null then raise exception 'that report has already been decided' using errcode = 'P0001', hint = 'decided'; end if;

  t := public.report_thing(r);
  owner := coalesce((t->>'owner')::uuid, r.user_id);
  select name into gname from public.groups where id = coalesce((t->>'group_id')::bigint, r.group_id);
  self_harm := r.reason = 'self_harm';

  -- Every open report on the same thing, decided once.
  -- Who to thank: everybody who reported it and still has an account. A report whose
  -- reporter has since deleted theirs is decided like any other, and thanks nobody.
  select array_agg(id), coalesce(array_agg(distinct by_user) filter (where by_user is not null), '{}') into ids, reporters
    from public.reports
   where resolved_at is null and what = r.what
     and (case when r.what = 'user' then thing_id is null and user_id = r.user_id else thing_id = r.thing_id end);

  perform set_config('quota.moderating', 'on', true);
  if r.thing_id is not null then
    if p_decision = 'kept' then
      if r.what = 'post' then update public.posts set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'story' then update public.stories set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'comment' then update public.comments set hidden_at = null where id = r.thing_id and removed_at is null;
      elsif r.what = 'message' then update public.messages set hidden_at = null where id = r.thing_id and removed_at is null;
      end if;
    else
      if r.what = 'post' then update public.posts set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'story' then update public.stories set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'comment' then update public.comments set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      elsif r.what = 'message' then update public.messages set removed_at = coalesce(removed_at, now()), hidden_at = coalesce(hidden_at, now()) where id = r.thing_id;
      end if;
    end if;
  end if;

  if p_decision = 'removed' then
    prior := public.active_strikes(owner);
    select x.strike, x.strike_no, x.suspend into v_strike, v_no, v_suspend
      from public.strike_outcome(prior, coalesce(p_serious, false), self_harm) x;
    if v_strike then
      insert into public.strikes (user_id, report_id, created_by) values (owner, r.id, auth.uid()) returning id into sid;
    end if;
    if v_suspend then
      update public.profiles set suspended_at = coalesce(suspended_at, now()), suspended_by = auth.uid() where id = owner;
    end if;
  end if;

  update public.reports
     set resolved_at = v_now, resolution = p_decision, decided_by = auth.uid(),
         raw_reason = case when p_decision = 'removed' then nullif(trim(coalesce(p_raw, '')), '') end,
         polished_reason = case when p_decision = 'removed' then nullif(trim(coalesce(p_polished, '')), '') end,
         strike_no = v_no,
         suspended = v_suspend
   where id = any (ids);
  perform set_config('quota.moderating', 'off', true);

  return jsonb_build_object('report_id', r.id, 'report_ids', to_jsonb(ids), 'decision', p_decision,
    'what', r.what, 'thing_id', r.thing_id, 'poster_id', owner, 'group_name', gname,
    'posted_at', t->'posted_at', 'self_harm', self_harm,
    'strike_no', v_no, 'suspended', v_suspend,
    'reporters', to_jsonb(reporters));
end $$;
revoke all on function public.moderate_report(bigint, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.moderate_report(bigint, text, text, text, boolean) to authenticated;

-- ============================================================
-- v60 (how often: days a week, a monthly total, a yearly total): safe to run on an existing
-- project, and safe to run twice. Run it BEFORE the app that uses it goes out, then redeploy
-- `notify` and `wheelday` (paste their bundled.ts, or deploy with the CLI).
--
-- A group could already be every day or only on certain days (v13). Now there are five:
--
--   daily    every day, as it always was
--   days     only on the days in active_days; any other day leaves a streak alone
--   weekly   any per_week days (1 to 6) of each Monday-to-Sunday week. The quota is per day,
--            and a week counts once it has that many days that met it
--   monthly  the quota is a total for the calendar month: every post's amount adds up
--   yearly   the same, for the calendar year
--
-- Streaks are still worked out on the phone, from posts; nothing here stores one. What the
-- server has to know is when to nag, and that is what changes below: a week is only chased
-- once the days left in it are only just enough, and a month or a year never daily, just
-- once in its last three days if the total is still short.
-- ============================================================

alter table public.groups add column if not exists schedule text not null default 'daily';
alter table public.groups add column if not exists per_week smallint;
alter table public.groups drop constraint if exists groups_schedule_known;
alter table public.groups add constraint groups_schedule_known
  check (schedule in ('daily', 'days', 'weekly', 'monthly', 'yearly'));
-- Only a week has a number of days, and it is never all seven: that is every day.
alter table public.groups drop constraint if exists groups_per_week_sane;
alter table public.groups add constraint groups_per_week_sane
  check ((per_week is null or per_week between 1 and 6) and (schedule <> 'weekly' or per_week is not null));

-- Every group that already has fewer than seven days set has always meant "only on certain
-- days", and is called that now. Only a group still on the default is touched, so running
-- this twice changes nothing, and neither does a group somebody has since set to a week.
update public.groups set schedule = 'days'
 where schedule = 'daily' and coalesce(array_length(active_days, 1), 0) between 1 and 6;

-- The stretch a day falls in, named by its first and last days. A week is ISO, Monday to
-- Sunday, which is how the app draws one. Cast to timestamp rather than left to become a
-- timestamptz, so the answer cannot depend on the session's time zone.
create or replace function public.period_start(p_schedule text, p_day date) returns date
language sql immutable set search_path = public as $$
  select case p_schedule
    when 'weekly' then date_trunc('week', p_day::timestamp)::date
    when 'monthly' then date_trunc('month', p_day::timestamp)::date
    when 'yearly' then date_trunc('year', p_day::timestamp)::date
    else p_day end;
$$;
create or replace function public.period_end(p_schedule text, p_day date) returns date
language sql immutable set search_path = public as $$
  select case p_schedule
    when 'weekly' then (date_trunc('week', p_day::timestamp) + interval '6 days')::date
    when 'monthly' then (date_trunc('month', p_day::timestamp) + interval '1 month' - interval '1 day')::date
    when 'yearly' then (date_trunc('year', p_day::timestamp) + interval '1 year' - interval '1 day')::date
    else p_day end;
$$;

-- What somebody has put in towards one metric between two days. A post the group voided,
-- or one taken down, never counted, exactly as the app leaves it out.
create or replace function public.done_between(p_group bigint, p_user uuid, p_metric text, p_from date, p_to date)
returns numeric language sql stable set search_path = public as $$
  select coalesce(sum(po.amount), 0) from public.posts po
   where po.group_id = p_group and po.user_id = p_user and po.metric = p_metric
     and po.day between p_from and p_to and po.removed_at is null
     and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld');
$$;

-- The days of a week before p_day on which the whole daily quota was met.
create or replace function public.week_hits_before(p_group bigint, p_user uuid, p_day date)
returns int language sql stable set search_path = public as $$
  select count(*)::int
    from public.groups g, generate_series(public.period_start('weekly', p_day), p_day - 1, interval '1 day') d
   where g.id = p_group and jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
     and not exists (select 1 from jsonb_array_elements(g.quotas) q
                      where public.done_between(p_group, p_user, q->>'metric', d::date, d::date) < (q->>'target')::numeric);
$$;

-- Whether today is a day this group needs something from this person at all: every day, a
-- set day, or a day a week can no longer do without because the days left in it are only
-- just enough for the days still needed. Never for a month or a year: those are a total,
-- and nobody is told every day that a total is not in yet.
create or replace function public.goal_due(p_group bigint, p_user uuid, p_day date)
returns boolean language plpgsql stable set search_path = public as $$
declare g public.groups; need int;
begin
  select * into g from public.groups where id = p_group;
  if not found then return false; end if;
  if g.schedule = 'days' then
    return g.active_days is null or array_length(g.active_days, 1) is null or extract(dow from p_day)::int = any (g.active_days);
  elsif g.schedule = 'weekly' then
    need := coalesce(g.per_week, 3) - public.week_hits_before(p_group, p_user, p_day);
    return need > 0 and (public.period_end('weekly', p_day) - p_day + 1) <= need;
  elsif g.schedule in ('monthly', 'yearly') then
    return false;
  end if;
  return true;
end $$;

-- What is still owed, per metric, and what kind of nag it is worth. 'day' is today's quota
-- on a day that needs it. 'period' is a month's or a year's total that is still short in
-- its last three days. Nothing at all for anything else, which is how a week on a Monday and
-- a month on the 10th stay quiet.
drop function if exists public.quota_owed(bigint, uuid, date);
create or replace function public.quota_owed(p_group bigint, p_user uuid, p_day date)
returns table (metric text, owed bigint, nag text)
language plpgsql stable set search_path = public as $$
declare g public.groups;
begin
  select * into g from public.groups where id = p_group;
  if not found then return; end if;
  if g.schedule in ('monthly', 'yearly') then
    if p_day < public.period_end(g.schedule, p_day) - 2 then return; end if;
    return query
      select x.m, x.left_to_do::bigint, 'period'::text from (
        select q->>'metric' as m, (q->>'target')::numeric
               - public.done_between(p_group, p_user, q->>'metric', public.period_start(g.schedule, p_day), p_day) as left_to_do
          from jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q) x
       where x.left_to_do > 0;
    return;
  end if;
  if not public.goal_due(p_group, p_user, p_day) then return; end if;
  return query
    select x.m, x.left_to_do::bigint, 'day'::text from (
      select q->>'metric' as m, (q->>'target')::numeric - public.done_between(p_group, p_user, q->>'metric', p_day, p_day) as left_to_do
        from jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q) x
     where x.left_to_do > 0;
end $$;

-- A challenge day is a day the posts marked with it meet the day's quota on their own. A
-- month's or a year's quota is a total that no one day is meant to meet, so in those groups a
-- day of the challenge is a day anything at all went in with it — the rule the app draws.
create or replace function public.challenge_day_count(p_spin bigint, p_today date)
returns int language sql stable set search_path = public as $$
  with s as (
    select sp.id, sp.user_id, sp.cycle, w.every_days, w.starts_on, g.quotas, g.schedule
      from public.spins sp
      join public.wheels w on w.id = sp.wheel_id
      join public.groups g on g.id = w.group_id
     where sp.id = p_spin
  ), span as (
    select s.*, (s.starts_on + (s.cycle * s.every_days))::date as c0,
                least((s.starts_on + ((s.cycle + 1) * s.every_days - 1))::date, p_today) as c1
      from s
  ), d as (
    select span.*, gs::date as day
      from span, lateral generate_series(span.c0, span.c1, interval '1 day') gs
     where span.c1 >= span.c0
  )
  select count(*)::int from d
   where jsonb_array_length(coalesce(d.quotas, '[]'::jsonb)) > 0
     and not exists (
       select 1 from jsonb_array_elements(d.quotas) q
        where coalesce((
                select sum(po.amount) from public.posts po
                 where po.spin_id = d.id and po.user_id = d.user_id and po.day = d.day
                   and po.metric = q->>'metric' and po.removed_at is null
                   and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
              ), 0) < case when d.schedule in ('monthly', 'yearly') then 1 else (q->>'target')::numeric end);
$$;
revoke all on function public.challenge_day_count(bigint, date) from public, anon, authenticated;

-- The day's one decision, as v56 left it, asking quota_owed() instead of reading every quota
-- as a day's. Two columns more, so it is dropped rather than replaced: the unit and the days
-- left, for the one new kind, 'period' — a month's or a year's total still short in its
-- last three days, said once per stretch at the hour the window would have opened. On that
-- day it stands in for the window message, so nobody gets two at once. Somebody with nothing
-- due today (a week with days to spare, a month mid-way) gets no window and is not lapsed:
-- not posting for three days is what a week of three days looks like.
--
-- It takes the moment to decide for, which is now unless something says otherwise. The cron
-- passes nothing; the tests pass a fixed one, because "the last three days of the month" and
-- "a Sunday" are not things a test can wait for.
drop function if exists public.notices_due_now();
drop function if exists public.notices_due_now(timestamptz);
create function public.notices_due_now(p_now timestamptz default now())
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int, unit text, days_left int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (p_now at time zone zone)::date as day,
           extract(hour from (p_now at time zone zone))::int as hr
      from folk
  ), plan0 as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           (w.created_at < p_now - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), plan as (
    select p.*, exists (select 1 from public.group_members gm
                         where gm.user_id = p.id and public.goal_due(gm.group_id, p.id, p.day)) as daydue
      from plan0 p
  ), owed as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname, g.schedule, o.metric, o.owed, o.nag
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral public.quota_owed(g.id, pl.id, pl.day) o
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from owed where nag = 'day' group by uid, day
  ), periodic as (
    -- One a stretch: not again if one went in the last three days, whichever group it named.
    select distinct on (o.uid) o.uid, o.day, o.gname,
           case o.schedule when 'yearly' then 'year' else 'month' end as unit,
           (public.period_end(o.schedule, o.day) - o.day + 1)::int as days_left,
           (select string_agg(o2.owed::text || ' ' || o2.metric, ', ' order by o2.metric)
              from owed o2 where o2.uid = o.uid and o2.gid = o.gid and o2.nag = 'period') as line
      from owed o
     where o.nag = 'period'
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = o.uid and r.kind = 'period' and r.day > o.day - 3)
     order by o.uid, public.period_end(o.schedule, o.day), o.gname
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed and daydue
    union all
    select pl.id, pl.day, 'period'::text, 24 - pl.slot from plan pl
      join periodic pe on pe.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
    union all
    select pl.id, pl.day, 'open'::text, 24 - pl.slot from plan pl
     where pl.hr = pl.slot and pl.daydue and not pl.lapsed
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.lc and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           case when w.kind = 'period' then pe.line else b.line end as line,
           c.done, c.needs, c.wname, pe.gname as pgname, pe.unit, pe.days_left
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join periodic pe on pe.uid = w.id and w.kind = 'period'
      -- The group a message names is one that needs something today.
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id and public.goal_due(g.id, w.id, w.day)
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), case when p.kind = 'period' then p.pgname end, p.gname, ''),
         coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int,
         coalesce(p.unit, ''), coalesce(p.days_left, 0)::int
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;

revoke all on function public.period_start(text, date) from public, anon, authenticated;
revoke all on function public.period_end(text, date) from public, anon, authenticated;
revoke all on function public.done_between(bigint, uuid, text, date, date) from public, anon, authenticated;
revoke all on function public.week_hits_before(bigint, uuid, date) from public, anon, authenticated;
revoke all on function public.goal_due(bigint, uuid, date) from public, anon, authenticated;
revoke all on function public.quota_owed(bigint, uuid, date) from public, anon, authenticated;
revoke all on function public.notices_due_now(timestamptz) from public, anon, authenticated;
grant execute on function public.notices_due_now(timestamptz) to service_role;

-- The invite page says what the group does before anybody has an account, and "50 pushups a
-- day" is wrong for a group that does 10 lb a month. Two columns more, so dropped and made
-- again, the same as v45 did.
drop function if exists public.code_group(text);
create function public.code_group(code text)
returns table (id bigint, name text, inviter text, quotas jsonb, members int, forfeit text, schedule text, per_week smallint)
language sql security definer stable set search_path = public as $$
  select g.id, g.name,
         coalesce(p.display_name, p.username),
         coalesce(g.quotas, '[]'::jsonb),
         (select count(*)::int from public.group_members gm where gm.group_id = g.id),
         g.forfeit, g.schedule, g.per_week
    from public.groups g
    left join public.invite_links l on l.code = code_group.code and l.group_id = g.id
    left join public.profiles p on p.id = l.inviter_id
   where g.id = coalesce(
           (select l2.group_id from public.invite_links l2 where l2.code = code_group.code),
           (select g2.id from public.groups g2 where g2.join_code = code_group.code));
$$;
revoke all on function public.code_group(text) from public;
grant execute on function public.code_group(text) to anon, authenticated;

-- ============================================================
-- v61 (a post of 0): safe to run on an existing project, and safe to run twice. Nothing to
-- redeploy: no function reads an amount as anything but a number to add up. Run it BEFORE the
-- app that allows 0 goes out, or a 0 posted from the new app is refused here.
--
-- A post's amount could be anything but 0 (v1: amount > 0). Now 0 is an amount like any
-- other: the proof, the caption and the comments, and nothing added to a total. Negative is
-- still refused, and so is no amount at all (the column was always not null).
--
-- Whether a 0 post counts follows the rules already here, untouched: anything that asks
-- whether somebody posted (lapsed, "others posted today") counts it, and anything that asks
-- whether a quota was reached (done_between, quota_owed, week_hits_before, a challenge day)
-- adds 0 to it, which reaches nothing that was not already reached.
-- ============================================================

-- The old check was declared on the column, so Postgres named it; dropped by what it says
-- rather than by that name, in case a project's copy was ever named differently, and so a
-- second run drops this block's own check and puts it straight back.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.posts'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ~ '\mamount\M'
  loop
    execute format('alter table public.posts drop constraint %I', c);
  end loop;
end $$;
alter table public.posts add constraint posts_amount_not_negative check (amount >= 0);

-- ============================================================
-- v62 (a badge at 10 days): safe to run on an existing project, and safe to run twice.
-- Nothing to redeploy. Run it whenever: until it is run, the app's 10 is refused here, the
-- app takes it back off the profile, and it asks again on the next load.
--
-- Badges started at 25 (v21). Now they start at 10, the first run that is past a week and a
-- bit. Only the list of numbers the table takes changes: every badge already earned is one
-- of the old numbers, all still on the list, so not one of them is touched.
-- ============================================================

-- The old check was declared on the column, so Postgres named it; dropped by what it says
-- rather than by that name, and so a second run drops this block's own check and puts it
-- straight back.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.badges'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ~ '\mstreak\M'
  loop
    execute format('alter table public.badges drop constraint %I', c);
  end loop;
end $$;
alter table public.badges add constraint badges_streak_check
  check (streak in (10, 25, 50, 100, 150, 250, 365, 500, 1000));

-- ============================================================
-- v63 (how long since somebody last posted): safe to run on an existing project, and safe to
-- run twice. Redeploy wheelday after it (or before: each side copes without the other).
--
-- The lapsed notice (v34, as v60 left it) goes to somebody who has posted nothing for three
-- days, and it always said "Three days since your last one", on day 3 and on day 30 alike.
-- notices_due_now() now hands back one more column, since_days: the days since their last
-- post that still stands, filled in for a lapsed notice only (null for anyone who has never
-- posted). Who gets which message, and the one-a-day rule, are exactly v60's: only the column
-- is new. A wheelday from before this ignores it; this wheelday without the column says three
-- days, the way it always did.
--
-- One column more, so it is dropped rather than replaced, the same as v60 did.
-- ============================================================
drop function if exists public.notices_due_now(timestamptz);
create function public.notices_due_now(p_now timestamptz default now())
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int, unit text, days_left int, since_days int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (p_now at time zone zone)::date as day,
           extract(hour from (p_now at time zone zone))::int as hr
      from folk
  ), plan0 as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           (w.created_at < p_now - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), plan as (
    select p.*, exists (select 1 from public.group_members gm
                         where gm.user_id = p.id and public.goal_due(gm.group_id, p.id, p.day)) as daydue
      from plan0 p
  ), owed as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname, g.schedule, o.metric, o.owed, o.nag
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral public.quota_owed(g.id, pl.id, pl.day) o
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from owed where nag = 'day' group by uid, day
  ), periodic as (
    -- One a stretch: not again if one went in the last three days, whichever group it named.
    select distinct on (o.uid) o.uid, o.day, o.gname,
           case o.schedule when 'yearly' then 'year' else 'month' end as unit,
           (public.period_end(o.schedule, o.day) - o.day + 1)::int as days_left,
           (select string_agg(o2.owed::text || ' ' || o2.metric, ', ' order by o2.metric)
              from owed o2 where o2.uid = o.uid and o2.gid = o.gid and o2.nag = 'period') as line
      from owed o
     where o.nag = 'period'
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = o.uid and r.kind = 'period' and r.day > o.day - 3)
     order by o.uid, public.period_end(o.schedule, o.day), o.gname
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed and daydue
    union all
    select pl.id, pl.day, 'period'::text, 24 - pl.slot from plan pl
      join periodic pe on pe.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
    union all
    select pl.id, pl.day, 'open'::text, 24 - pl.slot from plan pl
     where pl.hr = pl.slot and pl.daydue and not pl.lapsed
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.lc and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           case when w.kind = 'period' then pe.line else b.line end as line,
           c.done, c.needs, c.wname, pe.gname as pgname, pe.unit, pe.days_left
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join periodic pe on pe.uid = w.id and w.kind = 'period'
      -- The group a message names is one that needs something today.
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id and public.goal_due(g.id, w.id, w.day)
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), case when p.kind = 'period' then p.pgname end, p.gname, ''),
         coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int,
         coalesce(p.unit, ''), coalesce(p.days_left, 0)::int,
         -- How long it has really been, for a lapsed notice only: the days back from today, on
         -- their own clock, to their last post that still stands. Asked here rather than for
         -- everybody up in plan, so it is one lookup per lapsed person and not one per person.
         -- Null for somebody who has never posted.
         case when p.kind = 'lapsed' then
           (p.day - (select max(po.day) from public.posts po
                      where po.user_id = p.id and po.day <= p.day and po.removed_at is null))::int end
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;
revoke all on function public.notices_due_now(timestamptz) from public, anon, authenticated;
grant execute on function public.notices_due_now(timestamptz) to service_role;

-- ============================================================
-- v64 (the month's awards, told): safe to run on an existing project, and safe to run twice.
-- Redeploy wheelday before this or after it, either works: a wheelday from before v64 still
-- asks notices_due_now(), which this block leaves exactly as v63 made it, and the new one
-- asks day_notices_now() and, if this block is not there yet, notices_due_now() as before.
--
-- The awards themselves are worked out on each phone from the posts (Most in one video,
-- Longest streak, Never missed a day; see monthAwards in the app), the way streaks are, so
-- nothing here stores one. All the server needs is the one the notices name: who leads Most
-- in one video, which is a single post's amount and needs no rules about days.
--
-- award_top(): the biggest single post towards a group's first quota between two dates, by
-- somebody still in the group, with anything taken down or voided by an upheld flag left out
-- exactly as the app leaves it out. Every one tied for it, or nothing when the best is 0.
--
-- day_notices_now() is notices_due_now() with two kinds more, at the hour the window would
-- open, standing in for the window message so it is still one a day (a lapsed notice and a
-- month's or a year's 'period' one still come first):
--   awards  on the 1st, for each group of two or more somebody was in before the month
--           closed and that has awards to show: "Mornings' October awards are in."
--   beat    with three days of the month left, to everybody in such a group but whoever leads
--           Most in one video, unless either has blocked the other: "3 days left to beat
--           Sam's 120 pushups for Most in one video."
-- A function of its own rather than notices_due_now() again with a second argument: a
-- second notices_due_now() beside v63's would make every call to it ambiguous the moment an
-- older block was run again, and a wheelday from before this would then get nothing at all.
-- Both claim in day_reminders, so neither can repeat what the other already said.
-- ============================================================
drop function if exists public.award_top(bigint, date, date);
create or replace function public.award_top(p_group bigint, p_from date, p_to date)
returns table (user_id uuid, amount int, metric text)
language sql stable security definer set search_path = public as $$
  with m as (
    select g.quotas->0->>'metric' as metric from public.groups g where g.id = p_group
  ), c as (
    select po.user_id, po.amount::int as amount, po.metric
      from public.posts po join m on po.metric = m.metric
     where po.group_id = p_group and po.day between p_from and p_to
       and po.removed_at is null and po.amount > 0
       and exists (select 1 from public.group_members gm where gm.group_id = p_group and gm.user_id = po.user_id)
       and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
  )
  select distinct c.user_id, c.amount, c.metric from c where c.amount = (select max(c2.amount) from c c2);
$$;
revoke all on function public.award_top(bigint, date, date) from public, anon, authenticated;

drop function if exists public.day_notices_now(timestamptz);
create function public.day_notices_now(p_now timestamptz default now())
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int, unit text, days_left int, since_days int,
               award_month date, award_leaders text[], award_amount int, award_metric text, award_groups int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (p_now at time zone zone)::date as day,
           extract(hour from (p_now at time zone zone))::int as hr
      from folk
  ), plan0 as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           (w.created_at < p_now - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), plan as (
    select p.*, exists (select 1 from public.group_members gm
                         where gm.user_id = p.id and public.goal_due(gm.group_id, p.id, p.day)) as daydue
      from plan0 p
  ), owed as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname, g.schedule, o.metric, o.owed, o.nag
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral public.quota_owed(g.id, pl.id, pl.day) o
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from owed where nag = 'day' group by uid, day
  ), periodic as (
    -- One a stretch: not again if one went in the last three days, whichever group it named.
    select distinct on (o.uid) o.uid, o.day, o.gname,
           case o.schedule when 'yearly' then 'year' else 'month' end as unit,
           (public.period_end(o.schedule, o.day) - o.day + 1)::int as days_left,
           (select string_agg(o2.owed::text || ' ' || o2.metric, ', ' order by o2.metric)
              from owed o2 where o2.uid = o.uid and o2.gid = o.gid and o2.nag = 'period') as line
      from owed o
     where o.nag = 'period'
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = o.uid and r.kind = 'period' and r.day > o.day - 3)
     order by o.uid, public.period_end(o.schedule, o.day), o.gname
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), prize0 as (
    -- The month's awards (v64). At the hour the window would open, in each group of two or
    -- more: on the 1st, last month's are in; with three days of the month left (today
    -- counted), whoever leads Most in one video so far is there to be beaten.
    select pl.id as uid, pl.day, g.id as gid, g.name as gname,
           case when extract(day from pl.day) = 1 then 'awards' else 'beat' end as pkind,
           case when extract(day from pl.day) = 1 then (pl.day - interval '1 month')::date
                else date_trunc('month', pl.day)::date end as mfrom
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
     where pl.hr = pl.slot
       and (extract(day from pl.day) = 1 or public.period_end('monthly', pl.day) - pl.day = 2)
       and (select count(*) from public.group_members m2 where m2.group_id = g.id) >= 2
  ), prize1 as (
    select p0.*, t.leaders, t.leader_ids, t.amount, t.metric
      from prize0 p0
      cross join lateral (
        select array_agg(coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')
                         order by coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')) as leaders,
               array_agg(a.user_id) as leader_ids, max(a.amount)::int as amount, max(a.metric) as metric
          from public.award_top(p0.gid, p0.mfrom, case when p0.pkind = 'awards' then p0.day - 1 else p0.day end) a
          join public.profiles pr on pr.id = a.user_id
      ) t
     where t.amount is not null
       -- Last month's are in only for somebody who was in the group before it closed.
       and (p0.pkind = 'beat' or exists (select 1 from public.group_members gm
                                          where gm.group_id = p0.gid and gm.user_id = p0.uid
                                            and coalesce(gm.joined_at, '-infinity'::timestamptz) < p0.day))
       -- Somebody to beat is for everybody else, and never names somebody blocked either way.
       and (p0.pkind = 'awards' or (not (p0.uid = any(t.leader_ids))
            and not exists (select 1 from public.blocks b
                             where (b.by_user = p0.uid and b.user_id = any(t.leader_ids))
                                or (b.user_id = p0.uid and b.by_user = any(t.leader_ids)))))
  ), prize as (
    -- One a person, however many groups: the biggest number, then the oldest group.
    select distinct on (uid) uid, day, pkind, gname, mfrom, leaders, amount, metric,
           (count(*) over (partition by uid))::int as ngroups
      from prize1
     order by uid, amount desc, gid
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed and daydue
    union all
    select pl.id, pl.day, 'period'::text, 24 - pl.slot from plan pl
      join periodic pe on pe.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
    union all
    select pl.id, pl.day, pz.pkind, 24 - pl.slot from plan pl
      join prize pz on pz.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
    union all
    select pl.id, pl.day, 'open'::text, 24 - pl.slot from plan pl
     where pl.hr = pl.slot and pl.daydue and not pl.lapsed
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
       and not exists (select 1 from prize pz where pz.uid = pl.id)
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.lc and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           case when w.kind = 'period' then pe.line else b.line end as line,
           c.done, c.needs, c.wname, pe.gname as pgname, pe.unit, pe.days_left,
           pz.gname as zgname, pz.mfrom, pz.leaders, pz.amount as zamount, pz.metric as zmetric, pz.ngroups
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join periodic pe on pe.uid = w.id and w.kind = 'period'
      left join prize pz on pz.uid = w.id and w.kind in ('awards', 'beat')
      -- The group a message names is one that needs something today.
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id and public.goal_due(g.id, w.id, w.day)
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), case when p.kind = 'period' then p.pgname when p.kind in ('awards', 'beat') then p.zgname end, p.gname, ''),
         coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int,
         coalesce(p.unit, ''), coalesce(p.days_left, 0)::int,
         -- How long it has really been, for a lapsed notice only: the days back from today, on
         -- their own clock, to their last post that still stands. Asked here rather than for
         -- everybody up in plan, so it is one lookup per lapsed person and not one per person.
         -- Null for somebody who has never posted.
         case when p.kind = 'lapsed' then
           (p.day - (select max(po.day) from public.posts po
                      where po.user_id = p.id and po.day <= p.day and po.removed_at is null))::int end,
         p.mfrom, p.leaders, p.zamount, p.zmetric, p.ngroups
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;
revoke all on function public.day_notices_now(timestamptz) from public, anon, authenticated;
grant execute on function public.day_notices_now(timestamptz) to service_role;

-- ============================================================
-- v65 (hardening): safe to run on an existing project, and safe to run twice. Redeploy
-- `media` and `signin` after it (both call rate_ok(); media calls media_held()).
--
-- Who may call which function: anon only the two the signed-out pages use, code_group() and
-- quota_numbers(); authenticated only what the app calls and what its policies and guards
-- call as the user; service_role everything. Functions made after this start closed to anon.
--
-- Length limits on posts and groups, the same as the app's own fields; a per-person ceiling
-- on how fast posts, comments, messages, invites and groups can be written; and rate_ok(),
-- a counter the edge functions use for theirs.
-- ============================================================

-- A counter for the edge functions' own limits. Only the service role reaches it, and the
-- key is stored hashed, so an address or a username typed at sign-in is never kept.
create table if not exists public.rate_hits (
  key text not null,
  at timestamptz not null default now()
);
create index if not exists rate_hits_key_at on public.rate_hits (key, at);
create index if not exists rate_hits_at on public.rate_hits (at);
alter table public.rate_hits enable row level security;
revoke all on table public.rate_hits from public, anon, authenticated;

-- Counts one more against p_key and says yes, unless that would go over either limit, in
-- which case it counts nothing and says no.
create or replace function public.rate_ok(p_key text, p_short_max int, p_short interval, p_long_max int, p_long interval)
returns boolean language plpgsql security definer set search_path = public as $$
declare k text := encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex');
begin
  perform pg_advisory_xact_lock(hashtextextended(k, 65));
  delete from public.rate_hits where key = k and at < now() - greatest(p_short, p_long);
  if random() < 0.01 then delete from public.rate_hits where at < now() - interval '2 days'; end if;
  if (select count(*) from public.rate_hits where key = k and at > now() - p_short) >= p_short_max
     or (select count(*) from public.rate_hits where key = k and at > now() - p_long) >= p_long_max then
    return false;
  end if;
  insert into public.rate_hits (key) values (k);
  return true;
end $$;

-- Which of these files something still needs: anything a report points at, and any post or
-- story file whose row is hidden, taken down or has a report waiting on it. A clip's still
-- is asked about as its clip. The media function will not delete these, whoever asks.
create or replace function public.media_held(p_keys text[])
returns setof text language sql stable security definer set search_path = public as $$
  with k as (
    select x as key from unnest(p_keys) x
    union select left(x, -4) from unnest(p_keys) x where x ~* '\.(mp4|mov|webm|m4v)\.jpg$'
  )
  select r.media_path from public.reports r join k on k.key = r.media_path
  union select p.video_path from public.posts p join k on k.key = p.video_path
   where p.hidden_at is not null or p.removed_at is not null
      or exists (select 1 from public.reports r where r.what = 'post' and r.thing_id = p.id and r.resolved_at is null)
  union select s.media_path from public.stories s join k on k.key = s.media_path
   where s.hidden_at is not null or s.removed_at is not null
      or exists (select 1 from public.reports r where r.what = 'story' and r.thing_id = s.id and r.resolved_at is null);
$$;

-- How fast one person can write. Generous enough that nobody using the app reaches it.
-- Arguments: the column naming who wrote the row, then the most an hour and the most a day.
-- Only rows written as somebody (auth.uid() set) are counted against them.
create or replace function public.write_limit() returns trigger
language plpgsql security definer set search_path = public as $$
declare who uuid; n_hour int; n_day int;
begin
  if auth.uid() is null then return new; end if;
  who := (to_jsonb(new) ->> tg_argv[0])::uuid;
  if who is null then return new; end if;
  execute format('select count(*) filter (where created_at > now() - interval ''1 hour''), count(*)
                    from %I.%I where %I = $1 and created_at > now() - interval ''1 day''',
                 tg_table_schema, tg_table_name, tg_argv[0])
    into n_hour, n_day using who;
  if n_hour >= tg_argv[1]::int or n_day >= tg_argv[2]::int then
    raise exception 'That''s a lot in a short time. Take a short break and try again.'
      using errcode = 'P0001', hint = 'write_limit';
  end if;
  return new;
end $$;

create index if not exists posts_user_created on public.posts (user_id, created_at);
create index if not exists comments_user_created on public.comments (user_id, created_at);
create index if not exists messages_user_created on public.messages (user_id, created_at);
create index if not exists invites_from_created on public.invites (from_user, created_at);
create index if not exists groups_creator_created on public.groups (created_by, created_at);

drop trigger if exists posts_write_limit on public.posts;
create trigger posts_write_limit before insert on public.posts
  for each row execute function public.write_limit('user_id', '30', '100');
drop trigger if exists comments_write_limit on public.comments;
create trigger comments_write_limit before insert on public.comments
  for each row execute function public.write_limit('user_id', '60', '300');
drop trigger if exists messages_write_limit on public.messages;
create trigger messages_write_limit before insert on public.messages
  for each row execute function public.write_limit('user_id', '120', '1000');
-- Friend requests and group invites are both rows here.
drop trigger if exists invites_write_limit on public.invites;
create trigger invites_write_limit before insert on public.invites
  for each row execute function public.write_limit('from_user', '40', '150');
drop trigger if exists groups_write_limit on public.groups;
create trigger groups_write_limit before insert on public.groups
  for each row execute function public.write_limit('created_by', '10', '20');

-- Length limits, the same as the app's fields. Added unchecked and then checked, so the
-- check of what is already there does not hold a long lock; a second run finds them there.
do $$
declare c record;
begin
  for c in select * from (values
    ('posts', 'posts_caption_len', 'char_length(caption) <= 200'),
    ('posts', 'posts_metric_len', 'char_length(metric) <= 40'),
    ('groups', 'groups_name_len', 'char_length(name) <= 40'),
    ('groups', 'groups_goal_len', 'char_length(goal) <= 200')) v(t, n, expr)
  loop
    if not exists (select 1 from pg_constraint where conname = c.n and conrelid = format('public.%I', c.t)::regclass) then
      execute format('alter table public.%I add constraint %I check (%s) not valid', c.t, c.n, c.expr);
    end if;
    execute format('alter table public.%I validate constraint %I', c.t, c.n);
  end loop;
end $$;

-- Function privileges. Every function in public: closed to PUBLIC and anon, open to the
-- service role. Then anon gets the two signed-out ones back, and authenticated keeps only
-- the ones it needs. Granted by name, so every overload is covered.
do $$
declare f record;
  signed_out text[] := array['code_group', 'quota_numbers'];
  signed_in text[] := array[
    -- what the app calls
    'accept_invite', 'admin_agreements', 'am_moderator', 'chat_seen', 'close_due_flags', 'code_group',
    'create_group', 'delete_account', 'held_posts', 'join_by_code', 'lift_suspension', 'mod_names',
    'mod_open_count', 'mod_reports', 'moderate_report', 'mute_group', 'mutual_friends', 'my_files',
    'my_invite_code', 'my_profile', 'quota_numbers', 'record_consent', 'save_wheel', 'seen', 'sit_out',
    'spin', 'use_challenge',
    -- what row level security calls as the user
    'are_friends', 'can_see_comment', 'can_see_message', 'can_see_story', 'can_see_user', 'flag_group',
    'flag_owner', 'is_member', 'is_suspended', 'under_review',
    -- what the guards call as the user
    'moderating', 'via_service_role'];
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prokind = 'f' loop
    execute format('revoke execute on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
    if f.proname = any(signed_in) then
      execute format('grant execute on function %s to authenticated', f.sig);
    else
      execute format('revoke execute on function %s from authenticated', f.sig);
    end if;
    if f.proname = any(signed_out) then
      execute format('grant execute on function %s to anon', f.sig);
    end if;
  end loop;
end $$;
alter default privileges in schema public revoke execute on functions from anon;
alter default privileges revoke execute on functions from public;

-- ============================================================
-- v66 (hardening): safe to run on an existing project, and safe to run twice. Redeploy
-- `signin` after it (it calls rate_count() and rate_add()).
--
-- rate_count() and rate_add(): the same counter as rate_ok(), split in two, for a limit that
-- counts only some outcomes: ask first, and add only when the outcome is one that counts.
-- Service role only, and keys stored hashed, as rate_ok() keeps them.
--
-- And a fixed search_path on the four functions that had none. None of them reads a table,
-- so they get an empty one.
-- ============================================================
create or replace function public.rate_count(p_key text, p_window interval)
returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from public.rate_hits
   where key = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex') and at > now() - p_window;
$$;

create or replace function public.rate_add(p_keys text[])
returns void language plpgsql security definer set search_path = public as $$
begin
  if random() < 0.01 then delete from public.rate_hits where at < now() - interval '2 days'; end if;
  insert into public.rate_hits (key)
    select encode(sha256(convert_to(coalesce(k, ''), 'UTF8')), 'hex') from unnest(p_keys) k;
end $$;

revoke all on function public.rate_count(text, interval) from public, anon, authenticated;
revoke all on function public.rate_add(text[]) from public, anon, authenticated;
grant execute on function public.rate_count(text, interval) to service_role;
grant execute on function public.rate_add(text[]) to service_role;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('wheel_cycle', 'consents_append_only', 'chat_reads_stamp', 'borrow_slice') loop
    execute format('alter function %s set search_path = %L', f.sig, '');
  end loop;
end $$;

-- ============================================================
-- v67 (the lock screen card gets louder, and ends itself): safe to run on an existing
-- project, and safe to run twice. Adds only: one table, four functions, a trigger and a
-- cron job. Deploy the new `liveactivity` function (paste its bundled.ts) BEFORE running
-- this, or the cron calls a function that is not there yet (harmless, but it fails every
-- five minutes in cron.job_run_details).
--
-- The card on the lock screen from 10:15pm gets louder at 11pm, 11:30pm and 11:55pm, and
-- goes the moment a goal is done. While Quota is open the app does both. While it is shut
-- only a push can, so the app hands this table the card's own push token, and every five
-- minutes the cron asks liveactivity to push whatever has changed: the next stage once per
-- stage, or the end once a goal is done in any group. No token, no card: nothing is ever
-- started from here.
--
-- Stages are counted back from the card's deadline (midnight where the person is, which
-- the app sends), so nothing here needs a time zone. tz is kept only to read rows by.
-- ============================================================

create table if not exists public.live_activity_tokens (
  activity_id text primary key check (length(activity_id) between 1 and 100),
  user_id uuid not null references public.profiles on delete cascade,
  token text not null check (length(token) between 16 and 400),
  deadline timestamptz not null,
  day date not null,                -- the person's own date the card is for: what "done today" is read on
  tz text check (tz is null or length(tz) <= 64),
  -- What the card says (streak, unit, left, crew), so a push can say the same with only the
  -- stage moved on: a Live Activity push replaces the whole of what the card shows.
  state jsonb not null default '{}'::jsonb check (pg_column_size(state) <= 2048),
  -- The last stage pushed. A card starts at 2, from the app, so 2 is never pushed again.
  stage_sent int not null default 2,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A card is for one evening: midnight tonight, never a date somebody made up.
  check (deadline between created_at - interval '1 day' and created_at + interval '2 days')
);
create index if not exists live_activity_tokens_deadline on public.live_activity_tokens (deadline);
create index if not exists live_activity_tokens_user on public.live_activity_tokens (user_id);

-- The same rule as push_subscriptions: your own rows and nobody else's. The sender is the
-- service role, which row level security does not apply to.
alter table public.live_activity_tokens enable row level security;
drop policy if exists "own countdown cards" on public.live_activity_tokens;
create policy "own countdown cards" on public.live_activity_tokens
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.live_activity_tokens from anon;

-- A phone has one card at a time; a handful covers a few phones and a token changing. More
-- than that is not a phone, and every row is a push a night.
create or replace function public.live_activity_tokens_cap() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.live_activity_tokens where user_id = new.user_id) >= 10 then
    raise exception 'too many countdown cards';
  end if;
  return new;
end $$;
drop trigger if exists live_activity_tokens_cap on public.live_activity_tokens;
create trigger live_activity_tokens_cap before insert on public.live_activity_tokens
  for each row execute function public.live_activity_tokens_cap();

-- Which stage the end of a day is at, from the minutes left to midnight. The same numbers
-- as quotaStage in the app (index.html, QuotaActivityAttributes.swift) and stageAt in
-- liveactivity/message.ts.
create or replace function public.quota_stage(mins numeric) returns int
language sql immutable set search_path = '' as $$
  select case when mins <= 0 or mins > 240 then 0 when mins > 105 then 1 when mins > 60 then 2
              when mins > 30 then 3 when mins > 5 then 4 else 5 end;
$$;

-- Whether somebody has done a goal in any group on a day of theirs: every quota of the group
-- met by what went in that day, a voided or removed post not counting (done_between). For a
-- month or a year the total so far, and only on a day something went into it, so a total met
-- last week is not today's goal.
-- ponytail: the app's own rule (head.done in index.html) is the judge; this is the same for a
-- day, set days and a week, and the nearest the server can get for a total. The app also
-- ends the card itself the moment it sees the goal done, so this only has to catch a goal
-- done somewhere the app is not running (the website, another phone).
create or replace function public.goal_done(p_user uuid, p_day date) returns boolean
language sql stable set search_path = public as $$
  select exists (
    select 1 from public.group_members gm join public.groups g on g.id = gm.group_id
     where gm.user_id = p_user
       and jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
       and (g.schedule not in ('monthly', 'yearly')
            or exists (select 1 from public.posts po where po.group_id = g.id and po.user_id = p_user
                         and po.day = p_day and po.removed_at is null))
       and not exists (
         select 1 from jsonb_array_elements(g.quotas) q
          where public.done_between(g.id, p_user, q->>'metric',
                  case when g.schedule in ('monthly', 'yearly') then public.period_start(g.schedule, p_day) else p_day end,
                  p_day) < (q->>'target')::numeric));
$$;

-- What to push right now, claimed as it is returned: an overlapping run or a retried call
-- cannot push the same stage, or the same end, twice. A card whose goal is done ends,
-- whatever stage it is at; otherwise a card gets a stage it has not been sent yet. Cards
-- past their midnight are cleared away first: there is nothing left to push to.
create or replace function public.live_activity_due(at timestamptz default now())
returns table (activity_id text, token text, event text, stage int, state jsonb, deadline timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  delete from public.live_activity_tokens t where t.deadline < at - interval '10 minutes';
  return query
    update public.live_activity_tokens t set ended_at = at, updated_at = at
     where t.ended_at is null and t.deadline > at and public.goal_done(t.user_id, t.day)
    returning t.activity_id, t.token, 'end'::text, 0, t.state, t.deadline;
  return query
    update public.live_activity_tokens t
       set stage_sent = public.quota_stage(extract(epoch from t.deadline - at) / 60), updated_at = at
     where t.ended_at is null and t.deadline > at
       and public.quota_stage(extract(epoch from t.deadline - at) / 60) > t.stage_sent
    returning t.activity_id, t.token, 'update'::text, t.stage_sent, t.state, t.deadline;
end $$;

-- Named roles, not PUBLIC: on Supabase a revoke from PUBLIC leaves the direct grants to anon
-- and authenticated standing. Only the edge function needs the sender's query; the helpers
-- are called from inside security definer functions and need no grant at all.
revoke all on function public.live_activity_due(timestamptz) from public, anon, authenticated;
grant execute on function public.live_activity_due(timestamptz) to service_role;
revoke all on function public.quota_stage(numeric) from public, anon, authenticated;
revoke all on function public.goal_done(uuid, date) from public, anon, authenticated;
revoke all on function public.live_activity_tokens_cap() from public, anon, authenticated;

-- Every five minutes, but only while there is a card anywhere: a row lives from 10:15pm to
-- ten past midnight where its person is, so most runs are the one cheap exists() and no call.
-- The stages start on the hour, half hour and five to, which five minutes always lands on.
select cron.unschedule('live-activity-stages') where exists (select 1 from cron.job where jobname = 'live-activity-stages');
select cron.schedule('live-activity-stages', '*/5 * * * *', $cron$
  select net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/liveactivity',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-hook-secret', (select value from private.config where key = 'hook_secret')),
    body    := '{}'::jsonb
  ) where exists (select 1 from private.config where key = 'hook_secret' and value <> '')
      and exists (select 1 from public.live_activity_tokens);
$cron$);

-- ============================================================
-- v68 (Sign in with Apple in the iOS app): safe to run on an existing project, and safe
-- to run twice. Deploy the `apple` function after it, with its four secrets
-- (supabase/functions/apple/index.ts says which).
--
-- The refresh token Apple hands back for somebody who signed in with Apple, kept only so
-- it can be revoked when they delete their account. Nobody reads it but the service role:
-- row security is on with no policy at all, and the API roles have no grant on it. It goes
-- with the account (on delete cascade), after the function has revoked it.
-- ============================================================
create table if not exists public.apple_tokens (
  user_id uuid primary key references auth.users(id) on delete cascade,
  refresh_token text not null,
  updated_at timestamptz not null default now()
);
alter table public.apple_tokens enable row level security;
revoke all on table public.apple_tokens from public, anon, authenticated;
grant select, insert, update, delete on table public.apple_tokens to service_role;

-- ============================================================
-- v69 (a flag says how much): safe to run on an existing project, and safe to run twice.
--
-- A flag used to be all or nothing: upheld, and the whole post stopped counting. Now
-- whoever raises one says how much of it to take off, and an upheld flag takes off that
-- much and no more. flags.amount is null for the whole post, which is what every flag
-- raised before this is, and what the app sends until this block has run.
--
-- The post is still left exactly as it was (see v27). What a post counts for is its amount
-- less whatever upheld flags on it took off, never below nothing and never more than the
-- post in total, however many there are. post_counted() is that one rule, and everything
-- that adds up a day reads it instead of leaving an upheld post out.
-- ============================================================
alter table public.flags add column if not exists amount integer;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'flags_amount_positive'
                   and conrelid = 'public.flags'::regclass) then
    alter table public.flags add constraint flags_amount_positive check (amount >= 1);
  end if;
end $$;

create or replace function public.post_counted(p_post bigint, p_amount numeric)
returns numeric language sql stable set search_path = public as $$
  select greatest(0, p_amount - least(p_amount, coalesce((
    select sum(coalesce(f.amount, p_amount)) from public.flags f
     where f.post_id = p_post and f.outcome = 'upheld'), 0)));
$$;
revoke all on function public.post_counted(bigint, numeric) from public, anon, authenticated;

-- As v27's, and one thing more: an amount the size of the post or bigger is the whole post,
-- so it is stored as the whole post rather than as a number that would go stale.
create or replace function public.flag_open_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare zone text; nine timestamptz; whole int;
begin
  select coalesce(nullif(pr.tz, ''), 'UTC'), p.amount into zone, whole
    from public.posts p join public.profiles pr on pr.id = p.user_id where p.id = new.post_id;
  begin
    nine := ((now() at time zone zone)::date + time '21:00') at time zone zone;
  exception when others then
    nine := ((now() at time zone 'UTC')::date + time '21:00') at time zone 'UTC';
  end;
  new.by_user := auth.uid();
  new.created_at := now();
  new.outcome := null; new.closed_at := null;
  if new.amount is not null and (whole is null or new.amount >= whole) then new.amount := null; end if;
  new.closes_at := greatest(nine, now() + interval '30 minutes');
  return new;
end $$;

-- What somebody has put in towards one metric between two days: as v63's, with an upheld
-- flag taking off what it said rather than the whole post.
create or replace function public.done_between(p_group bigint, p_user uuid, p_metric text, p_from date, p_to date)
returns numeric language sql stable set search_path = public as $$
  select coalesce(sum(public.post_counted(po.id, po.amount)), 0) from public.posts po
   where po.group_id = p_group and po.user_id = p_user and po.metric = p_metric
     and po.day between p_from and p_to and po.removed_at is null;
$$;
revoke all on function public.done_between(bigint, uuid, text, date, date) from public, anon, authenticated;

-- The same for a challenge's days (as v63's otherwise).
create or replace function public.challenge_day_count(p_spin bigint, p_today date)
returns int language sql stable set search_path = public as $$
  with s as (
    select sp.id, sp.user_id, sp.cycle, w.every_days, w.starts_on, g.quotas, g.schedule
      from public.spins sp
      join public.wheels w on w.id = sp.wheel_id
      join public.groups g on g.id = w.group_id
     where sp.id = p_spin
  ), span as (
    select s.*, (s.starts_on + (s.cycle * s.every_days))::date as c0,
                least((s.starts_on + ((s.cycle + 1) * s.every_days - 1))::date, p_today) as c1
      from s
  ), d as (
    select span.*, gs::date as day
      from span, lateral generate_series(span.c0, span.c1, interval '1 day') gs
     where span.c1 >= span.c0
  )
  select count(*)::int from d
   where jsonb_array_length(coalesce(d.quotas, '[]'::jsonb)) > 0
     and not exists (
       select 1 from jsonb_array_elements(d.quotas) q
        where coalesce((
                select sum(public.post_counted(po.id, po.amount)) from public.posts po
                 where po.spin_id = d.id and po.user_id = d.user_id and po.day = d.day
                   and po.metric = q->>'metric' and po.removed_at is null
              ), 0) < case when d.schedule in ('monthly', 'yearly') then 1 else (q->>'target')::numeric end);
$$;
revoke all on function public.challenge_day_count(bigint, date) from public, anon, authenticated;

-- Most in one video is what a post counts for, so one cut down by a flag is judged at what
-- is left of it (as v64's otherwise).
drop function if exists public.award_top(bigint, date, date);
create or replace function public.award_top(p_group bigint, p_from date, p_to date)
returns table (user_id uuid, amount int, metric text)
language sql stable security definer set search_path = public as $$
  with m as (
    select g.quotas->0->>'metric' as metric from public.groups g where g.id = p_group
  ), c as (
    select po.user_id, public.post_counted(po.id, po.amount)::int as amount, po.metric
      from public.posts po join m on po.metric = m.metric
     where po.group_id = p_group and po.day between p_from and p_to
       and po.removed_at is null
       and exists (select 1 from public.group_members gm where gm.group_id = p_group and gm.user_id = po.user_id)
  )
  select distinct c.user_id, c.amount, c.metric from c
   where c.amount > 0 and c.amount = (select max(c2.amount) from c c2);
$$;
revoke all on function public.award_top(bigint, date, date) from public, anon, authenticated;

-- ============================================================
-- v70 (extra photos and videos on a post): safe to run on an existing project, and safe
-- to run twice. No redeploy: the media function already signs, and refuses to delete,
-- whatever media_held() says, and the app works without this block (it posts the live take
-- alone until the column is here).
--
-- A post is still its live take (video_path), which is the proof. Up to nine more pictures
-- or clips can ride along with it: they prove nothing and count for nothing, they are just
-- more to look at. Each is a file on R2 in the same folder as the take, named the same way:
--
--   extras  [{ "key": "<group>/<user>/<ms>.<ext>", "kind": "photo"|"video", "w": 1080, "h": 1350, "dur": 4.2 }]
--
-- The row is read through the policies posts already has, so whoever can see a post sees
-- its extras, and a report that hides the post hides all of it.
-- ============================================================
alter table public.posts add column if not exists extras jsonb;

-- Nine at most (ten in all with the live take; it was four until v70's limit was raised),
-- each a picture or a clip in the poster's own folder for this group. The
-- folder is what the media function judges a file by, so an extra cannot point at somebody
-- else's file and borrow their group's right to watch it.
create or replace function public.extras_ok(x jsonb, gid bigint, uid uuid) returns boolean
language sql immutable set search_path = public as $$
  select x is null or (jsonb_typeof(x) = 'array' and jsonb_array_length(x) <= 9 and not exists (
    select 1 from jsonb_array_elements(x) e
     where jsonb_typeof(e) <> 'object'
        or coalesce(e->>'kind', '') not in ('photo', 'video')
        or coalesce(e->>'key', '') !~ '^[0-9]+/[0-9a-f-]{36}/[A-Za-z0-9._-]+$'
        or split_part(e->>'key', '/', 1) <> gid::text
        or split_part(e->>'key', '/', 2) <> uid::text));
$$;
alter table public.posts drop constraint if exists posts_extras_ok;
alter table public.posts add constraint posts_extras_ok check (public.extras_ok(extras, group_id, user_id)) not valid;

-- What the group saw stays what it saw: extras are set when the post goes up and not after.
create or replace function public.post_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.id := old.id; new.user_id := old.user_id; new.group_id := old.group_id;
  new.metric := old.metric; new.amount := old.amount; new.day := old.day;
  new.created_at := old.created_at;
  new.challenge := old.challenge; new.spin_id := old.spin_id;
  if not public.via_service_role() then
    new.video_path := old.video_path; new.video_store := old.video_store;
    new.legacy_video_path := old.legacy_video_path;
    new.extras := old.extras;
  end if;
  return new;
end $$;

-- The keys of a post's extras, and each clip's still beside it.
create or replace function public.extra_keys(x jsonb) returns setof text
language sql immutable set search_path = public as $$
  select e->>'key' from jsonb_array_elements(case when jsonb_typeof(x) = 'array' then x else '[]'::jsonb end) e
   where e->>'key' is not null
  union all
  select (e->>'key') || '.jpg' from jsonb_array_elements(case when jsonb_typeof(x) = 'array' then x else '[]'::jsonb end) e
   where e->>'key' is not null and e->>'kind' = 'video';
$$;

-- Deleting your account removes every file first, extras included.
create or replace function public.my_files()
returns table (bucket text, path text)
language sql security definer stable set search_path = public as $$
  select case when video_store = 'r2' then 'r2' else 'proof' end, video_path
    from public.posts where user_id = auth.uid()
  union all
  select 'r2', k from public.posts p cross join lateral public.extra_keys(p.extras) k
   where p.user_id = auth.uid()
  union all
  select case when media_store = 'r2' then 'r2' else 'stories' end, media_path
    from public.stories where user_id = auth.uid() and media_path is not null;
$$;
revoke all on function public.my_files() from public, anon, authenticated;
grant execute on function public.my_files() to authenticated;

-- A report keeps a copy of the extras' keys beside the take's, so a post deleted with its
-- account still shows the moderators everything that was on it.
alter table public.reports add column if not exists media_extras jsonb;

create or replace function public.report_snapshot() returns trigger
language plpgsql security definer set search_path = public as $$
declare t record;
begin
  if new.what = 'user' or new.thing_id is null then return new; end if;
  if new.what = 'post' then
    select p.user_id, p.group_id, p.created_at, p.caption as body, p.video_path as path, p.video_store as store, p.extras
      into t from public.posts p where p.id = new.thing_id;
  elsif new.what = 'story' then
    select s.user_id, null::bigint as group_id, s.created_at, coalesce(s.body, '') as body, s.media_path as path, s.media_store as store, null::jsonb as extras
      into t from public.stories s where s.id = new.thing_id;
  elsif new.what = 'comment' then
    select c.user_id, p.group_id, c.created_at, c.body, null::text as path, null::text as store, null::jsonb as extras
      into t from public.comments c left join public.posts p on p.id = c.post_id where c.id = new.thing_id;
  elsif new.what = 'message' then
    select m.user_id, m.group_id, m.created_at, m.body, null::text as path, null::text as store, null::jsonb as extras
      into t from public.messages m where m.id = new.thing_id;
  end if;
  if t.user_id is not null and t.user_id = new.user_id then
    new.body := left(coalesce(t.body, ''), 1000);
    new.media_path := t.path;
    new.media_store := t.store;
    new.media_extras := t.extras;
    new.thing_posted_at := t.created_at;
    new.group_id := coalesce(t.group_id, new.group_id);
  end if;
  return new;
end $$;
revoke all on function public.report_snapshot() from public, anon, authenticated;

-- Every file something still needs, extras with the rest: the media function will not
-- delete an extra of a post that is hidden, taken down or waiting on a report, nor one a
-- report saved a copy of.
create or replace function public.media_held(p_keys text[])
returns setof text language sql stable security definer set search_path = public as $$
  with k as (
    select x as key from unnest(p_keys) x
    union select left(x, -4) from unnest(p_keys) x where x ~* '\.(mp4|mov|webm|m4v)\.jpg$'
  )
  select r.media_path from public.reports r join k on k.key = r.media_path
  union select p.video_path from public.posts p join k on k.key = p.video_path
   where p.hidden_at is not null or p.removed_at is not null
      or exists (select 1 from public.reports r where r.what = 'post' and r.thing_id = p.id and r.resolved_at is null)
  union select s.media_path from public.stories s join k on k.key = s.media_path
   where s.hidden_at is not null or s.removed_at is not null
      or exists (select 1 from public.reports r where r.what = 'story' and r.thing_id = s.id and r.resolved_at is null)
  union select e.k from public.reports r cross join lateral public.extra_keys(r.media_extras) e(k) join k on k.key = e.k
  union select e.k from public.posts p cross join lateral public.extra_keys(p.extras) e(k) join k on k.key = e.k
   where p.hidden_at is not null or p.removed_at is not null
      or exists (select 1 from public.reports r where r.what = 'post' and r.thing_id = p.id and r.resolved_at is null);
$$;

-- What the moderators are shown about a post includes its extras.
create or replace function public.report_thing(r public.reports) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if r.what = 'post' then
    select jsonb_build_object('owner', p.user_id, 'group_id', p.group_id, 'posted_at', p.created_at,
             'caption', p.caption, 'metric', p.metric, 'amount', p.amount, 'challenge', p.challenge,
             'path', p.video_path, 'store', p.video_store, 'extras', p.extras,
             'hidden_at', p.hidden_at, 'removed_at', p.removed_at)
      into out from public.posts p where p.id = r.thing_id;
  elsif r.what = 'story' then
    select jsonb_build_object('owner', s.user_id, 'group_id', null, 'posted_at', s.created_at, 'caption', coalesce(s.body, ''),
             'kind', s.kind, 'path', s.media_path, 'store', s.media_store, 'hidden_at', s.hidden_at, 'removed_at', s.removed_at)
      into out from public.stories s where s.id = r.thing_id;
  elsif r.what = 'comment' then
    select jsonb_build_object('owner', c.user_id, 'group_id', p.group_id, 'posted_at', c.created_at, 'caption', c.body,
             'post_id', c.post_id, 'hidden_at', c.hidden_at, 'removed_at', c.removed_at)
      into out from public.comments c left join public.posts p on p.id = c.post_id where c.id = r.thing_id;
  elsif r.what = 'message' then
    select jsonb_build_object('owner', m.user_id, 'group_id', m.group_id, 'posted_at', m.created_at, 'caption', m.body,
             'hidden_at', m.hidden_at, 'removed_at', m.removed_at)
      into out from public.messages m where m.id = r.thing_id;
  end if;
  -- Gone (deleted, or taken with the post it was under): the copy the report saved.
  return coalesce(out, jsonb_build_object('owner', r.user_id, 'group_id', r.group_id, 'posted_at', r.thing_posted_at,
    'caption', r.body, 'path', r.media_path, 'store', r.media_store, 'extras', r.media_extras, 'gone', r.what <> 'user'));
end $$;
revoke all on function public.report_thing(public.reports) from public, anon, authenticated;

-- And the list hands them on, beside the take.
create or replace function public.mod_reports(status text default 'open') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare out jsonb;
begin
  if not public.am_moderator() then
    raise exception 'only a moderator can see this' using errcode = '42501';
  end if;
  with base as (
    select r.*, r.what || ':' || coalesce(r.thing_id::text, r.user_id::text) as k, public.report_thing(r) as t
      from public.reports r
     where case when status = 'done' then r.resolved_at is not null else r.resolved_at is null end
  ), grouped as (
    select b.k,
           case when status = 'done' then b.resolved_at else null end as decided_at,
           (array_agg(b.id order by b.created_at))[1] as id,
           count(*)::int as n,
           min(b.created_at) as first_at,
           jsonb_agg(jsonb_build_object('id', b.id, 'reason', b.reason, 'details', b.details, 'at', b.created_at,
             'name', coalesce(nullif(rp.display_name, ''), rp.username), 'username', rp.username) order by b.created_at) as reporters
      from base b left join public.profiles rp on rp.id = b.by_user
     group by b.k, case when status = 'done' then b.resolved_at else null end
  ), cards as (
    select g.*, r.what, r.thing_id, r.reason, r.details, r.body, r.media_path, r.resolution, r.resolved_at,
           r.polished_reason, r.strike_no, r.suspended as did_suspend, r.email_sent_at, r.email_error,
           r.t, coalesce((r.t->>'owner')::uuid, r.user_id) as owner,
           coalesce((r.t->>'group_id')::bigint, r.group_id) as gid, r.decided_by
      from grouped g join base r on r.id = g.id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'what', c.what, 'thing_id', c.thing_id, 'reason', c.reason, 'details', c.details,
           'body', c.body, 'n', c.n, 'reported_at', c.first_at, 'reporters', c.reporters,
           'poster_id', c.owner, 'poster_name', coalesce(nullif(po.display_name, ''), po.username),
           'poster_username', po.username, 'poster_avatar', po.avatar_path,
           'group_id', c.gid, 'group_name', gr.name,
           'posted_at', c.t->'posted_at', 'caption', coalesce(c.t->>'caption', c.body), 'metric', c.t->>'metric',
           'amount', c.t->'amount', 'challenge', c.t->>'challenge', 'kind', c.t->>'kind', 'post_id', c.t->'post_id',
           'path', coalesce(c.t->>'path', c.media_path), 'store', c.t->>'store', 'extras', c.t->'extras', 'gone', coalesce((c.t->>'gone')::boolean, false),
           'hidden', c.t->>'hidden_at' is not null, 'removed', c.t->>'removed_at' is not null,
           'strikes', public.active_strikes(c.owner), 'suspended', po.suspended_at is not null,
           'resolution', c.resolution, 'resolved_at', c.resolved_at,
           'decided_by_name', coalesce(nullif(dm.name, ''), nullif(dp.display_name, ''), dp.username),
           'polished_reason', c.polished_reason, 'strike_no', c.strike_no, 'did_suspend', c.did_suspend,
           'email_sent_at', c.email_sent_at, 'email_error', c.email_error)
         order by c.sort), '[]'::jsonb)
    into out
    from (select cards.*, case when status = 'done' then -extract(epoch from cards.resolved_at)
                               else extract(epoch from cards.first_at) end as sort
            from cards order by sort limit 200) c
    left join public.profiles po on po.id = c.owner
    left join public.profiles dp on dp.id = c.decided_by
    left join public.moderators dm on dm.user_id = c.decided_by
    left join public.groups gr on gr.id = c.gid;
  return out;
end $$;
revoke all on function public.mod_reports(text) from public, anon, authenticated;
grant execute on function public.mod_reports(text) to authenticated;

-- ============================================================
-- v71 (night and countdown): safe to run on an existing project, and safe to run twice.
-- Worth running. Redeploy `liveactivity` and `wheelday` (paste their bundled.ts) BEFORE
-- running this: an older liveactivity would pass the new 'missed' rows to Apple as an event
-- it does not know, and the card would stay. A new liveactivity and wheelday work with or
-- without this block (they never see a 'missed' row or a streak until it is run).
--
-- The lock screen card goes at midnight. Until now a card whose goal was never done turned
-- into "Today's over" and stayed until it was swiped away. Now live_activity_due() ends it
-- the first run after its midnight, as 'missed', which liveactivity sends as an end that
-- removes the card at once, without a sound. The cron runs every minute rather than every
-- five, so that happens within a minute of midnight and the 11pm, 11:30pm and 11:55pm drops
-- land on time. A row is deleted only after its end has gone out, in a later run.
--
-- The evening notice is the night one: at 21:00 where the person is on most nights and at
-- 20:00 on some (night_hour, a hash of the person and the date, like slot_hour), still only
-- to somebody who has not finished today and never the same day as a lapsed or challenge
-- notice. It carries their current day streak (day_streak), so it can name it.
-- ============================================================

-- 21:00 two nights in three, 20:00 the third, moving from night to night and never within one.
create or replace function public.night_hour(uid uuid, d date) returns int
language sql immutable set search_path = public as $$
  select case when abs(hashtext(uid::text || d::text || ':night')::bigint) % 3 = 0 then 20 else 21 end;
$$;
revoke all on function public.night_hour(uuid, date) from public, anon, authenticated;

-- Somebody's current day streak as of the end of yesterday (today is still going): the days
-- in a row anything counted, in any group, the way the number at the top of the app counts
-- (overallRun in index.html). A day counts when a day's quota was met in one of their groups
-- that day, or anything went into a month's or a year's total. A day nothing was due anywhere
-- is stepped over; a day something was due and nothing counted ends it, except the first such
-- day of each calendar month, which the month's pass covers. A server's nearest reading of the
-- phone's rule, for a notification: it does not store anything, and the app stays the judge.
create or replace function public.day_streak(p_user uuid, p_today date) returns int
language plpgsql stable set search_path = public as $$
declare
  good date[]; first_day date; d date; n int := 0; kept int := 0;
begin
  select array_agg(distinct x.day) into good
    from (select po.group_id, po.day from public.posts po
           where po.user_id = p_user and po.day between p_today - 400 and p_today - 1 and po.removed_at is null
             and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld')
           group by po.group_id, po.day) x
    join public.groups g on g.id = x.group_id
    join public.group_members gm on gm.group_id = g.id and gm.user_id = p_user
   where g.schedule in ('monthly', 'yearly')
      or (jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
          and not exists (select 1 from jsonb_array_elements(g.quotas) q
                           where public.done_between(g.id, p_user, q->>'metric', x.day, x.day) < (q->>'target')::numeric));
  if good is null then return 0; end if;
  select min(v) into first_day from unnest(good) v;
  for i in 1 .. 400 loop
    d := p_today - i;
    exit when d < first_day;
    if d = any(good) then
      n := n + 1; kept := n;
    elsif exists (select 1 from public.group_members gm
                   where gm.user_id = p_user and coalesce(gm.joined_at::date, '-infinity'::date) < d
                     and public.goal_due(gm.group_id, p_user, d)) then
      -- A miss. Covered only if it is the month's first.
      exit when exists (
        select 1 from generate_series(greatest(date_trunc('month', d::timestamp)::date, first_day), d - 1, interval '1 day') e(day)
         where not (e.day::date = any(good))
           and exists (select 1 from public.group_members gm
                        where gm.user_id = p_user and coalesce(gm.joined_at::date, '-infinity'::date) < e.day::date
                          and public.goal_due(gm.group_id, p_user, e.day::date)));
      n := n + 1;
    end if;
  end loop;
  return kept;
end $$;
revoke all on function public.day_streak(uuid, date) from public, anon, authenticated;

-- The day's notices as v64 made them, with the night one moved to night_hour and one column
-- more, so it is dropped rather than replaced.
drop function if exists public.day_notices_now(timestamptz);
create function public.day_notices_now(p_now timestamptz default now())
returns table (user_id uuid, kind text, hours int, group_name text, others int, mates int,
               line text, done int, needs int, unit text, days_left int, since_days int,
               award_month date, award_leaders text[], award_amount int, award_metric text, award_groups int,
               streak int)
language sql security definer set search_path = public as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (p_now at time zone zone)::date as day,
           extract(hour from (p_now at time zone zone))::int as hr
      from folk
  ), plan0 as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           public.night_hour(w.id, w.day) as nh,
           (w.created_at < p_now - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), plan as (
    select p.*, exists (select 1 from public.group_members gm
                         where gm.user_id = p.id and public.goal_due(gm.group_id, p.id, p.day)) as daydue
      from plan0 p
  ), owed as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname, g.schedule, o.metric, o.owed, o.nag
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral public.quota_owed(g.id, pl.id, pl.day) o
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from owed where nag = 'day' group by uid, day
  ), periodic as (
    -- One a stretch: not again if one went in the last three days, whichever group it named.
    select distinct on (o.uid) o.uid, o.day, o.gname,
           case o.schedule when 'yearly' then 'year' else 'month' end as unit,
           (public.period_end(o.schedule, o.day) - o.day + 1)::int as days_left,
           (select string_agg(o2.owed::text || ' ' || o2.metric, ', ' order by o2.metric)
              from owed o2 where o2.uid = o.uid and o2.gid = o.gid and o2.nag = 'period') as line
      from owed o
     where o.nag = 'period'
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = o.uid and r.kind = 'period' and r.day > o.day - 3)
     order by o.uid, public.period_end(o.schedule, o.day), o.gname
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), prize0 as (
    -- The month's awards (v64). At the hour the window would open, in each group of two or
    -- more: on the 1st, last month's are in; with three days of the month left (today
    -- counted), whoever leads Most in one video so far is there to be beaten.
    select pl.id as uid, pl.day, g.id as gid, g.name as gname,
           case when extract(day from pl.day) = 1 then 'awards' else 'beat' end as pkind,
           case when extract(day from pl.day) = 1 then (pl.day - interval '1 month')::date
                else date_trunc('month', pl.day)::date end as mfrom
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
     where pl.hr = pl.slot
       and (extract(day from pl.day) = 1 or public.period_end('monthly', pl.day) - pl.day = 2)
       and (select count(*) from public.group_members m2 where m2.group_id = g.id) >= 2
  ), prize1 as (
    select p0.*, t.leaders, t.leader_ids, t.amount, t.metric
      from prize0 p0
      cross join lateral (
        select array_agg(coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')
                         order by coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')) as leaders,
               array_agg(a.user_id) as leader_ids, max(a.amount)::int as amount, max(a.metric) as metric
          from public.award_top(p0.gid, p0.mfrom, case when p0.pkind = 'awards' then p0.day - 1 else p0.day end) a
          join public.profiles pr on pr.id = a.user_id
      ) t
     where t.amount is not null
       -- Last month's are in only for somebody who was in the group before it closed.
       and (p0.pkind = 'beat' or exists (select 1 from public.group_members gm
                                          where gm.group_id = p0.gid and gm.user_id = p0.uid
                                            and coalesce(gm.joined_at, '-infinity'::timestamptz) < p0.day))
       -- Somebody to beat is for everybody else, and never names somebody blocked either way.
       and (p0.pkind = 'awards' or (not (p0.uid = any(t.leader_ids))
            and not exists (select 1 from public.blocks b
                             where (b.by_user = p0.uid and b.user_id = any(t.leader_ids))
                                or (b.user_id = p0.uid and b.by_user = any(t.leader_ids)))))
  ), prize as (
    -- One a person, however many groups: the biggest number, then the oldest group.
    select distinct on (uid) uid, day, pkind, gname, mfrom, leaders, amount, metric,
           (count(*) over (partition by uid))::int as ngroups
      from prize1
     order by uid, amount desc, gid
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed and daydue
    union all
    select pl.id, pl.day, 'period'::text, 24 - pl.slot from plan pl
      join periodic pe on pe.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
    union all
    select pl.id, pl.day, pz.pkind, 24 - pl.slot from plan pl
      join prize pz on pz.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
    union all
    select pl.id, pl.day, 'open'::text, 24 - pl.slot from plan pl
     where pl.hr = pl.slot and pl.daydue and not pl.lapsed
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
       and not exists (select 1 from prize pz where pz.uid = pl.id)
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    -- The night one (v71): at 20:00 or 21:00 where they are, never beside a lapsed or a
    -- challenge notice the same day, even one that went out at another hour.
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.nh and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = pl.id and r.day = pl.day and r.kind in ('lapsed', 'challenge'))
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           case when w.kind = 'period' then pe.line else b.line end as line,
           c.done, c.needs, c.wname, pe.gname as pgname, pe.unit, pe.days_left,
           pz.gname as zgname, pz.mfrom, pz.leaders, pz.amount as zamount, pz.metric as zmetric, pz.ngroups
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join periodic pe on pe.uid = w.id and w.kind = 'period'
      left join prize pz on pz.uid = w.id and w.kind in ('awards', 'beat')
      -- The group a message names is one that needs something today.
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id and public.goal_due(g.id, w.id, w.day)
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), case when p.kind = 'period' then p.pgname when p.kind in ('awards', 'beat') then p.zgname end, p.gname, ''),
         coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int,
         coalesce(p.unit, ''), coalesce(p.days_left, 0)::int,
         -- How long it has really been, for a lapsed notice only: the days back from today, on
         -- their own clock, to their last post that still stands. Asked here rather than for
         -- everybody up in plan, so it is one lookup per lapsed person and not one per person.
         -- Null for somebody who has never posted.
         case when p.kind = 'lapsed' then
           (p.day - (select max(po.day) from public.posts po
                      where po.user_id = p.id and po.day <= p.day and po.removed_at is null))::int end,
         p.mfrom, p.leaders, p.zamount, p.zmetric, p.ngroups,
         -- Their own day streak, for the night one only: one count per person it goes to.
         case when p.kind = 'lastcall' then public.day_streak(p.id, p.day) end
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;
revoke all on function public.day_notices_now(timestamptz) from public, anon, authenticated;
grant execute on function public.day_notices_now(timestamptz) to service_role;

-- What to push right now, as v67 had it, and one thing more: a card whose midnight has passed
-- and that was never ended is ended now and handed back as 'missed' (or 'end', if the goal
-- turned out done after all). The columns are the same, so this replaces it in place. Rows
-- are deleted ten minutes after their midnight only once an earlier run has ended them, so a
-- card always gets its end before its row goes; anything a day old goes whatever it is.
create or replace function public.live_activity_due(at timestamptz default now())
returns table (activity_id text, token text, event text, stage int, state jsonb, deadline timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  delete from public.live_activity_tokens t
   where (t.deadline < at - interval '10 minutes' and t.ended_at is not null and t.ended_at < at)
      or t.deadline < at - interval '1 day';
  return query
    update public.live_activity_tokens t set ended_at = at, updated_at = at
     where t.ended_at is null and t.deadline <= at
    returning t.activity_id, t.token,
              case when public.goal_done(t.user_id, t.day) then 'end'::text else 'missed'::text end,
              0, t.state, t.deadline;
  return query
    update public.live_activity_tokens t set ended_at = at, updated_at = at
     where t.ended_at is null and t.deadline > at and public.goal_done(t.user_id, t.day)
    returning t.activity_id, t.token, 'end'::text, 0, t.state, t.deadline;
  return query
    update public.live_activity_tokens t
       set stage_sent = public.quota_stage(extract(epoch from t.deadline - at) / 60), updated_at = at
     where t.ended_at is null and t.deadline > at
       and public.quota_stage(extract(epoch from t.deadline - at) / 60) > t.stage_sent
    returning t.activity_id, t.token, 'update'::text, t.stage_sent, t.state, t.deadline;
end $$;
revoke all on function public.live_activity_due(timestamptz) from public, anon, authenticated;
grant execute on function public.live_activity_due(timestamptz) to service_role;

-- Every minute now, still only while there is a card anywhere: the end at midnight and each
-- stage's drop go out within a minute rather than within five.
select cron.unschedule('live-activity-stages') where exists (select 1 from cron.job where jobname = 'live-activity-stages');
select cron.schedule('live-activity-stages', '* * * * *', $cron$
  select net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/liveactivity',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-hook-secret', (select value from private.config where key = 'hook_secret')),
    body    := '{}'::jsonb
  ) where exists (select 1 from private.config where key = 'hook_secret' and value <> '')
      and exists (select 1 from public.live_activity_tokens);
$cron$);

-- ============================================================
-- v72 (notifications follow the account): safe to run on an existing project, and safe to
-- run twice. No function to redeploy. The app works with or without it: until it is run,
-- the app falls back to writing the row itself as it always did.
--
-- A phone's push endpoint is the primary key of push_subscriptions, so it belongs to one
-- account at a time, and row level security only lets that account touch it. A phone that
-- signed out of one account and into another kept getting the first one's notifications:
-- the second could neither take the row over nor delete it. claim_push is "this phone is
-- mine now": the row ends up the caller's whoever had it, and any countdown card the old
-- owner had on that phone goes with it. release_push is sign-out: the caller's own row for
-- that endpoint, and their cards on it, are deleted.
--
-- A countdown card now says which phone it is on (the same endpoint), so the server can
-- find a phone's cards. Null for a card saved by an older app or with notifications off.
-- ============================================================
alter table public.live_activity_tokens add column if not exists endpoint text;
do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'live_activity_tokens_endpoint_len') then
    alter table public.live_activity_tokens add constraint live_activity_tokens_endpoint_len
      check (endpoint is null or length(endpoint) <= 1000);
  end if;
end $c$;
create index if not exists live_activity_tokens_endpoint on public.live_activity_tokens (endpoint);

create or replace function public.claim_push(p_endpoint text, p_p256dh text default '', p_auth text default '')
returns void language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if p_endpoint is null or length(p_endpoint) not between 8 and 1000 then
    raise exception 'not a push endpoint' using errcode = '22023';
  end if;
  insert into public.push_subscriptions (endpoint, user_id, p256dh, auth)
    values (p_endpoint, me, coalesce(p_p256dh, ''), coalesce(p_auth, ''))
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
  delete from public.live_activity_tokens t where t.endpoint = p_endpoint and t.user_id <> me;
end $$;
revoke all on function public.claim_push(text, text, text) from public, anon;
grant execute on function public.claim_push(text, text, text) to authenticated;

create or replace function public.release_push(p_endpoint text)
returns void language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  delete from public.push_subscriptions s where s.endpoint = p_endpoint and s.user_id = me;
  delete from public.live_activity_tokens t where t.endpoint = p_endpoint and t.user_id = me;
end $$;
revoke all on function public.release_push(text) from public, anon;
grant execute on function public.release_push(text) to authenticated;

-- ============================================================
-- v73 (one answer for the day streak, whose turn it is, words sent once): safe to run on an
-- existing project, and safe to run twice. Nothing stored changes. Run it before the app
-- that goes with it, then redeploy notify, wheelday, liveactivity and moderation; until they
-- are, and on a phone still running an older copy of the app, everything works as it did.
--
-- day_streak (v71) was the server's nearest reading of the number at the top of the app. It
-- is now the same number: the same rules as overallRun in index.html, kept to them by the
-- same cases (test/streak-cases.json, run against both). What that changes from v71: today
-- counts once it is done; a pass belongs to each group rather than to the person; a day
-- posted towards a week counts; a goal done on a group's day off does not; nothing counts
-- from before somebody joined; a wheel that breaks the streak breaks it here too; and a
-- day that would be a miss is a rest day when a set-days or weekly group's own streak was
-- already going and came through that day unbroken.
-- ============================================================

-- Whether a wheel set to break the streak broke it on this day: the day its cycle closed,
-- with no spin, or a challenge not done on enough days (brokeStreak in index.html).
create or replace function public.wheel_broke(p_group bigint, p_user uuid, p_day date, p_today date) returns boolean
language sql stable set search_path = public as $$
  select p_day < p_today and exists (
    select 1
      from public.wheels w
      join public.groups g on g.id = w.group_id
      left join public.spins sp on sp.wheel_id = w.id and sp.user_id = p_user and sp.cycle = public.wheel_cycle(w, p_day)
     where w.group_id = p_group and w.active and w.breaks_streak and p_day >= w.starts_on
       and w.starts_on + ((public.wheel_cycle(w, p_day) + 1) * w.every_days - 1) = p_day
       and (sp.id is null or (not sp.sat_out and public.challenge_required(sp.id) > (
         -- The days whose posts with this very challenge met the day's quota on their own.
         select count(*) from generate_series(p_day - w.every_days + 1, p_day, interval '1 day') d
          where jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
            and not exists (
              select 1 from jsonb_array_elements(g.quotas) q
               where coalesce((
                       select sum(public.post_counted(po.id, po.amount)) from public.posts po
                        where po.group_id = g.id and po.user_id = p_user and po.spin_id = sp.id and po.day = d::date
                          and po.metric = q->>'metric' and po.removed_at is null
                          and po.challenge = coalesce(nullif(sp.challenge_override, ''),
                                (select nullif(r->>'value', public.borrow_slice()) from jsonb_array_elements(sp.results) r
                                  where r->>'kind' = 'challenge' limit 1), '')), 0)
                     < case when g.schedule in ('monthly', 'yearly') then 1 else (q->>'target')::numeric end)))));
$$;
revoke all on function public.wheel_broke(bigint, uuid, date, date) from public, anon, authenticated;

create or replace function public.day_streak(p_user uuid, p_today date) returns int
language plpgsql stable set search_path = public as $$
declare
  first_day date; z int; i int; d date; g record; zone text;
  posted date[]; good date[]; covered date[]; made date[]; months text[];
  is_good boolean[]; is_covered boolean[]; is_due boolean[]; is_going boolean[];
  going boolean; due boolean; wk date; n int := 0; kept int := 0;
begin
  select case when p.tz in (select name from pg_timezone_names) then p.tz else 'UTC' end into zone
    from public.profiles p where p.id = p_user;
  -- Nothing counts before the first day anything was posted, so that is as far back as it looks.
  select min(po.day) into first_day from public.posts po
    join public.group_members gm on gm.group_id = po.group_id and gm.user_id = p_user
   where po.user_id = p_user and po.day <= p_today and po.removed_at is null;
  if first_day is null then return 0; end if;
  z := p_today - first_day + 1;
  is_good := array_fill(false, array[z]); is_covered := is_good; is_due := is_good; is_going := is_good;

  for g in
    select gr.id, gr.quotas, gr.schedule in ('daily', 'days') as by_day, gr.schedule, gr.per_week,
           case when gr.schedule = 'days' and array_length(gr.active_days, 1) > 0 then gr.active_days end as on_days,
           (coalesce(gm.joined_at, gr.created_at) at time zone coalesce(zone, 'UTC'))::date as start
      from public.group_members gm join public.groups gr on gr.id = gm.group_id
     where gm.user_id = p_user
  loop
    -- The days anything was posted that the group did not throw out whole.
    select coalesce(array_agg(distinct po.day), '{}') into posted from public.posts po
     where po.group_id = g.id and po.user_id = p_user and po.removed_at is null
       and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld' and f.amount is null);
    good := posted; covered := '{}'; made := '{}';
    if g.by_day or g.schedule = 'weekly' then
      -- The days the day's quota was met.
      select coalesce(array_agg(x), '{}') into made from unnest(posted) x
       where not exists (select 1 from jsonb_array_elements(g.quotas) q
                          where public.done_between(g.id, p_user, q->>'metric', x, x) < (q->>'target')::numeric);
    end if;
    if g.by_day then
      select coalesce(array_agg(x), '{}') into good from unnest(made) x where not public.wheel_broke(g.id, p_user, x, p_today);
      -- This group's own pass: the first day of each month it was due and not done.
      months := '{}';
      for i in greatest(coalesce(g.start + 1 - p_today, -400), -400) .. -1 loop
        d := p_today + i;
        continue when g.on_days is not null and not (extract(dow from d)::int = any (g.on_days));
        continue when d = any (good) or to_char(d, 'YYYY-MM') = any (months);
        months := months || to_char(d, 'YYYY-MM'); covered := covered || d;
      end loop;
    end if;

    going := false;
    for i in 1 .. z loop
      d := first_day + i - 1;
      continue when d < g.start;
      if g.on_days is not null and not (extract(dow from d)::int = any (g.on_days)) then
        if going then is_going[i] := true; end if;      -- its day off, with its streak going
        continue;
      end if;
      if d = any (good) then is_good[i] := true; going := true; continue; end if;
      continue when d = g.start;                         -- the day they joined counts only if they did it
      if g.by_day then
        if d = any (covered) then is_covered[i] := true; else is_due[i] := true; going := false; end if;
      elsif g.schedule = 'weekly' then
        wk := public.period_start('weekly', d);
        n := (select count(*) from unnest(made) x where x between wk and d);
        due := coalesce(g.per_week, 3) - n > 0 and wk + 7 - d <= coalesce(g.per_week, 3) - n;
        if due then
          if d < p_today then is_due[i] := true; end if;
        elsif not is_good[i] and not is_going[i]
          and not exists (select 1 from generate_series(wk, d, interval '1 day') e where public.wheel_broke(g.id, p_user, e::date, p_today))
          and (n >= coalesce(g.per_week, 3)
            or ((g.start is null or g.start < wk)
                and (select count(*) from unnest(made) x where x between wk - 7 and wk - 1) >= coalesce(g.per_week, 3)
                and not exists (select 1 from generate_series(wk - 7, wk - 1, interval '1 day') e where public.wheel_broke(g.id, p_user, e::date, p_today))))
        then is_going[i] := true;
        end if;
      elsif d < p_today and d = public.period_end(g.schedule, d) then
        -- A month or a year is missed on its last day, unless it was made before it.
        if exists (select 1 from jsonb_array_elements(g.quotas) q
                    where public.done_between(g.id, p_user, q->>'metric', public.period_start(g.schedule, d), d - 1) < (q->>'target')::numeric)
        then is_due[i] := true; end if;
      end if;
    end loop;
  end loop;

  -- Back from today, or from yesterday while today is still going. A covered day only
  -- carries a run, so the count stops at the earliest day that was done.
  n := 0;
  for i in reverse z .. 1 loop
    continue when i = z and not is_good[i];
    if is_good[i] then n := n + 1; kept := n;
    elsif is_covered[i] then n := n + 1;
    elsif is_due[i] and not is_going[i] then exit;
    end if;
  end loop;
  return kept;
end $$;
revoke all on function public.day_streak(uuid, date) from public, anon, authenticated;

-- Who in a group still owes something there today, each on their own clock: what a push
-- about somebody else's post asks before it says "your turn". On a day group's day off
-- nobody does, and nor does anybody whose day, week, month or year is already in. A week
-- still short is owed on any day that is not in yet.
create or replace function public.group_owing(p_group bigint, p_now timestamptz default now())
returns table (user_id uuid) language sql stable set search_path = public as $$
  select x.user_id from (
    select gm.user_id, g.schedule, g.quotas, coalesce(g.per_week, 3) as per_week,
           case when g.schedule = 'days' then public.goal_due(g.id, gm.user_id, t.d) else true end as asked,
           t.d, public.period_start(case when g.schedule in ('monthly', 'yearly') then g.schedule end, t.d) as since
      from public.group_members gm
      join public.groups g on g.id = gm.group_id
      join public.profiles p on p.id = gm.user_id
      cross join lateral (select (p_now at time zone case when p.tz in (select name from pg_timezone_names) then p.tz else 'UTC' end)::date as d) t
     where gm.group_id = p_group) x
   where x.asked
     and exists (select 1 from jsonb_array_elements(coalesce(x.quotas, '[]'::jsonb)) q
                  where public.done_between(p_group, x.user_id, q->>'metric', x.since, x.d) < (q->>'target')::numeric)
     and (x.schedule <> 'weekly' or public.week_hits_before(p_group, x.user_id, x.d) < x.per_week);
$$;
revoke all on function public.group_owing(bigint, timestamptz) from public, anon, authenticated;
grant execute on function public.group_owing(bigint, timestamptz) to service_role;

-- One Apple provider token for every instance of every function that sends. Apple refuses a
-- sender that changes its token more than once in 20 minutes (429
-- TooManyProviderTokenUpdates), and each cold start used to bring one of its own. A function
-- offers the one it just made and is handed the one in use: its own, only when there was
-- none, the one there is 45 minutes old, or the key has been changed. The token is good for
-- an hour and signs nothing but pushes; only the functions can ask for it.
create table if not exists private.push_token (
  one boolean primary key default true check (one),
  kid text not null, token text not null, made_at timestamptz not null default now()
);
revoke all on private.push_token from public, anon, authenticated;
create or replace function public.share_push_token(p_kid text, p_token text)
returns table (token text, made_at timestamptz) language sql security definer set search_path = '' as $$
  insert into private.push_token as t (one, kid, token, made_at) values (true, p_kid, p_token, now())
  on conflict (one) do update set
    token   = case when t.kid = excluded.kid and t.made_at > now() - interval '45 minutes' then t.token else excluded.token end,
    made_at = case when t.kid = excluded.kid and t.made_at > now() - interval '45 minutes' then t.made_at else excluded.made_at end,
    kid     = excluded.kid
  returning t.token, t.made_at;
$$;
revoke all on function public.share_push_token(text, text) from public, anon, authenticated;
grant execute on function public.share_push_token(text, text) to service_role;

-- Words that go out once. The phone gives every comment and message an id of its own before
-- it sends it, and tries again under the same one, so a message whose answer was lost on the
-- way back cannot be posted twice: the second is refused, and the refusal says the first is
-- here. Older copies of the app send none, and nothing changes for them.
alter table public.comments add column if not exists client_id uuid;
alter table public.messages add column if not exists client_id uuid;
create unique index if not exists comments_sent_once on public.comments (user_id, client_id) where client_id is not null;
create unique index if not exists messages_sent_once on public.messages (user_id, client_id) where client_id is not null;

create or replace function public.words_edit_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Nothing about where it was said, by whom or when can change.
  new.id := old.id; new.user_id := old.user_id; new.created_at := old.created_at; new.client_id := old.client_id;
  if tg_table_name = 'comments' then
    new.post_id := old.post_id;
  else
    new.group_id := old.group_id; new.a := old.a; new.b := old.b;
  end if;
  -- The one other change: a reply lets go of what it answered when that is deleted, which
  -- the database does itself through the foreign key.
  new.reply_to := case when new.reply_to is null then null else old.reply_to end;
  if new.body is distinct from old.body then
    if old.created_at < now() - interval '15 minutes' then
      raise exception 'too late to edit' using errcode = 'P0001', hint = 'edits close 15 minutes after sending';
    end if;
    new.edited_at := now();
  else
    new.edited_at := old.edited_at;
  end if;
  return new;
end $$;

-- The API reads the new columns from now on.
notify pgrst, 'reload schema';

-- ============================================================
-- v74 (finding, joining, leaving and deleting groups): safe to run on an existing project,
-- and safe to run twice. Run it before the app that uses it goes out, and redeploy `notify`
-- and `wheelday` after it.
--
-- A group can be found by its name, or by somebody in it, and asked to join. All a search
-- says is a group's picture, name, goal and how many are in it. The groups and
-- group_members policies are not opened by an inch: the functions below are the only way to
-- see a group you are not in, and none of them returns who is in it.
--
-- Being findable is new, so nobody is until they have agreed to the terms that say so: a
-- person once they have, a group once its owner has.
-- ============================================================

-- The first version of the terms that says groups and people can be found.
create or replace function public.findable(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles p
                  where p.id = uid and p.username is not null and p.suspended_at is null
                    and p.terms_accepted_at is not null and p.terms_version >= '2026-12-27');
$$;
create or replace function public.blocked_between(x uuid, y uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.blocks where (by_user = x and user_id = y) or (by_user = y and user_id = x));
$$;

-- ---- asking to join
-- One row per person per group, whatever became of it, so there is only ever one open
-- request between the two. `asked` is what the person who asked is shown: a no is silent, so
-- a request that was declined still says "Requested" to them.
create table if not exists public.join_requests (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.groups on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  status text not null default 'open' check (status in ('open', 'cancelled', 'declined', 'accepted')),
  asked boolean not null default true,
  created_at timestamptz not null default now(),
  told_at timestamptz not null default now(),        -- when the owner was last pushed about it
  answered_at timestamptz,
  unique (group_id, user_id)
);
create index if not exists join_requests_user on public.join_requests (user_id);
alter table public.join_requests enable row level security;
revoke all on table public.join_requests from public, anon, authenticated;
grant select on table public.join_requests to authenticated;
-- The owner and nobody else, and only what is waiting: the person who asked is not to learn
-- of a no from here either. Every write goes through a function.
drop policy if exists "the owner sees who is asking" on public.join_requests;
create policy "the owner sees who is asking" on public.join_requests for select
  using (status = 'open' and exists (select 1 from public.groups g where g.id = group_id and g.created_by = auth.uid()));

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'join_requests') then
    alter publication supabase_realtime add table public.join_requests;
  end if;
end $$;

-- Whether this person could ask to join this group: it can be found, they are not in it,
-- and nothing stands between them and its owner.
create or replace function public.can_find_group(gid bigint, uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.groups g
                  where g.id = gid and g.created_by is not null and public.findable(g.created_by)
                    and exists (select 1 from public.group_members o where o.group_id = g.id and o.user_id = g.created_by)
                    and not exists (select 1 from public.group_members m where m.group_id = g.id and m.user_id = uid)
                    and not public.blocked_between(uid, g.created_by));
$$;

-- What a search may say about a group. This list is the whole of it.
create or replace function public.group_card(gid bigint, uid uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', g.id, 'name', g.name, 'avatar_path', g.avatar_path, 'quotas', g.quotas,
           'schedule', g.schedule, 'per_week', g.per_week, 'active_days', g.active_days,
           'people', (select count(*) from public.group_members m where m.group_id = g.id),
           'requested', exists (select 1 from public.join_requests r where r.group_id = g.id and r.user_id = uid and r.asked
                                   and (r.status = 'open' or (r.status = 'declined' and r.answered_at > now() - interval '7 days'))))
    from public.groups g where g.id = gid;
$$;

-- Who may look at all: an account that has finished setting up and is not suspended.
create or replace function public.finder() returns uuid
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_set_up(me) then raise exception 'finish setting up first'; end if;
  if public.is_suspended(me) then raise exception 'this account is suspended'; end if;
  return me;
end $$;

create or replace function public.find_groups(p_q text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.finder();
  s text := lower(btrim(left(coalesce(p_q, ''), 60)));
  pat text; handle text;
begin
  if char_length(ltrim(s, '@')) < 2 then return jsonb_build_object('groups', '[]'::jsonb, 'people', '[]'::jsonb); end if;
  if not public.rate_ok('find:' || me, 60, '1 minute', 1000, '1 day') then
    raise exception 'That''s a lot of searching. Take a short break and try again.' using errcode = 'P0001', hint = 'write_limit';
  end if;
  -- What was typed is text to look for, never a pattern.
  pat := replace(replace(replace(s, '\', '\\'), '%', '\%'), '_', '\_');
  handle := ltrim(pat, '@');
  return jsonb_build_object(
    'groups', coalesce((select jsonb_agg(public.group_card(f.id, me) order by f.at, f.name, f.id)
        from (select g.id, lower(g.name) as name, case when lower(g.name) like pat || '%' then 0 else 1 end as at
                from public.groups g
               where lower(g.name) like '%' || pat || '%' and public.can_find_group(g.id, me)
               order by 3, 2, 1 limit 20) f), '[]'::jsonb),
    'people', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'username', f.username, 'display_name', f.display_name,
                 'avatar_path', f.avatar_path, 'groups', f.n) order by f.at, f.username)
        from (select p.id, p.username, p.display_name, p.avatar_path,
                     case when p.username like handle || '%' or lower(coalesce(p.display_name, '')) like handle || '%' then 0 else 1 end as at,
                     (select count(*) from public.group_members m where m.user_id = p.id and public.can_find_group(m.group_id, me)) as n
                from public.profiles p
               where p.id <> me and (p.username like '%' || handle || '%' or lower(coalesce(p.display_name, '')) like '%' || handle || '%')
                 and public.findable(p.id) and not public.blocked_between(me, p.id)
               order by 5, 2 limit 20) f), '[]'::jsonb));
end $$;

-- One person, opened: the groups of theirs that can be found.
create or replace function public.groups_of_person(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := public.finder();
begin
  if not public.rate_ok('find:' || me, 60, '1 minute', 1000, '1 day') then
    raise exception 'That''s a lot of searching. Take a short break and try again.' using errcode = 'P0001', hint = 'write_limit';
  end if;
  if p_user is null or not public.findable(p_user) or public.blocked_between(me, p_user) then return '[]'::jsonb; end if;
  return coalesce((select jsonb_agg(public.group_card(g.id, me) order by lower(g.name), g.id)
                     from public.groups g join public.group_members m on m.group_id = g.id and m.user_id = p_user
                    where public.can_find_group(g.id, me)), '[]'::jsonb);
end $$;

create or replace function public.ask_to_join(gid bigint) returns text
language plpgsql security definer set search_path = public as $$
declare me uuid := public.finder(); r public.join_requests;
begin
  if public.is_member(gid) then return 'member'; end if;
  if not public.can_find_group(gid, me) then raise exception 'that group can''t be joined right now'; end if;
  select * into r from public.join_requests where group_id = gid and user_id = me for update;
  if r.id is not null and r.status = 'open' then return 'requested'; end if;
  -- Said no within the week: nothing is sent, and nothing gives it away.
  if r.id is not null and r.status = 'declined' and r.answered_at > now() - interval '7 days' then
    update public.join_requests set asked = true where id = r.id;
    return 'requested';
  end if;
  if not public.rate_ok('join:' || me, 10, '1 hour', 20, '1 day') then
    raise exception 'That''s a lot of requests for one day. Try again tomorrow.' using errcode = 'P0001', hint = 'write_limit';
  end if;
  -- Asking, cancelling and asking again puts it back in front of the owner without another
  -- push the same day.
  insert into public.join_requests (group_id, user_id) values (gid, me)
  on conflict (group_id, user_id) do update set status = 'open', asked = true, created_at = now(), answered_at = null,
    told_at = case when join_requests.status = 'accepted' or join_requests.told_at < now() - interval '1 day' then now() else join_requests.told_at end;
  return 'requested';
end $$;

create or replace function public.cancel_join(gid bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  update public.join_requests
     set asked = false, status = case when status = 'open' then 'cancelled' else status end
   where group_id = gid and user_id = auth.uid() and status in ('open', 'declined');
end $$;

-- Who is waiting on the person asking, with enough to know them by.
create or replace function public.join_requests_for_me()
returns table (id bigint, group_id bigint, user_id uuid, username text, display_name text, avatar_path text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select r.id, r.group_id, r.user_id, p.username, p.display_name, p.avatar_path, r.created_at
    from public.join_requests r
    join public.groups g on g.id = r.group_id and g.created_by = auth.uid()
    join public.profiles p on p.id = r.user_id and p.suspended_at is null
   where r.status = 'open' and not public.blocked_between(r.user_id, auth.uid())
     and not exists (select 1 from public.group_members m where m.group_id = r.group_id and m.user_id = r.user_id)
   order by r.created_at;
$$;

create or replace function public.answer_join(p_id bigint, p_yes boolean) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); r public.join_requests;
begin
  if me is null then raise exception 'not signed in'; end if;
  select q.* into r from public.join_requests q join public.groups g on g.id = q.group_id and g.created_by = me
   where q.id = p_id for update of q;
  if r.id is null then raise exception 'that request is not yours to answer'; end if;
  if r.status <> 'open' then return; end if;                -- answered already, or taken back
  if not coalesce(p_yes, false) then
    update public.join_requests set status = 'declined', answered_at = now() where id = r.id;
    return;
  end if;
  if public.is_suspended(r.user_id) or public.blocked_between(me, r.user_id) then
    raise exception 'that request is no longer open';
  end if;
  update public.join_requests set status = 'accepted', asked = false, answered_at = now() where id = r.id;
  -- The same row accepting an invite writes, and an invite still waiting is answered by it.
  insert into public.group_members (group_id, user_id) values (r.group_id, r.user_id) on conflict do nothing;
  delete from public.invites where type = 'group' and group_id = r.group_id and to_user = r.user_id;
end $$;

-- In by another door (an invite, a link): nothing left to ask for.
create or replace function public.join_request_settled() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.join_requests where group_id = new.group_id and user_id = new.user_id and status <> 'accepted';
  return new;
end $$;
drop trigger if exists group_members_settle_requests on public.group_members;
create trigger group_members_settle_requests after insert on public.group_members
  for each row execute function public.join_request_settled();

drop trigger if exists join_requests_notify on public.join_requests;
create trigger join_requests_notify after insert on public.join_requests
  for each row when (new.status = 'open') execute function public.notify_hook('join_request');
drop trigger if exists join_requests_again on public.join_requests;
create trigger join_requests_again after update on public.join_requests
  for each row when (new.status = 'open' and new.told_at is distinct from old.told_at) execute function public.notify_hook('join_request');
drop trigger if exists join_requests_accepted on public.join_requests;
create trigger join_requests_accepted after update on public.join_requests
  for each row when (new.status = 'accepted' and old.status is distinct from new.status) execute function public.notify_hook('join_accepted');

-- ---- who owns a group
-- created_by is now what decides who may let people in and who may delete it all, and the
-- update policy lets any member write any column. So it only ever changes from in here; a
-- member's own update keeps what was there. An account being deleted clears it through the
-- foreign key, which is a trigger of its own (depth 2), and is let past.
create or replace function public.group_owner_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.created_by is distinct from old.created_by
     and pg_trigger_depth() = 1 and coalesce(current_setting('quota.handing_on', true), '') <> 'yes' then
    new.created_by := old.created_by;
  end if;
  return new;
end $$;
drop trigger if exists groups_owner_guard on public.groups;
create trigger groups_owner_guard before update on public.groups
  for each row execute function public.group_owner_guard();

-- Whoever has been in it longest after the one going. A null joined_at is from before that
-- was written down, so it is the earliest there is.
create or replace function public.hand_on_group(gid bigint, p_from uuid) returns void
language plpgsql security definer set search_path = public as $$
declare heir uuid;
begin
  select m.user_id into heir from public.group_members m join public.profiles p on p.id = m.user_id
   where m.group_id = gid and m.user_id <> p_from
   order by m.joined_at nulls first, p.created_at nulls first, m.user_id limit 1;
  if heir is null then return; end if;
  perform set_config('quota.handing_on', 'yes', true);
  update public.groups set created_by = heir where id = gid;
  perform set_config('quota.handing_on', '', true);
end $$;

-- ---- files whose rows are gone
-- SQL cannot delete a file, and a delete that failed used to leave one behind for good. So
-- what a deleted group leaves is written down in the same transaction, and the functions
-- take it from here: at once, and again every hour for any that did not go.
create table if not exists public.gone_files (
  id bigint generated always as identity primary key,
  store text not null check (store in ('r2', 'proof', 'avatars')),
  path text not null,
  tries int not null default 0,
  next_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (store, path)
);
alter table public.gone_files enable row level security;
revoke all on table public.gone_files from public, anon, authenticated;
grant all on table public.gone_files to service_role;

-- Claimed as it is handed out, so two runs never hold the same one, and handed out again
-- later (longer each time, a day at most) unless it is crossed off.
create or replace function public.gone_files_due(p_max int default 200)
returns table (id bigint, store text, path text)
language plpgsql security definer set search_path = public as $$
begin
  -- A file a report is keeping is not ours to remove.
  delete from public.gone_files f using public.media_held(array(select x.path from public.gone_files x where x.next_at <= now())) h
   where f.next_at <= now() and (f.path = h or f.path = h || '.jpg');
  return query
    update public.gone_files f
       set tries = f.tries + 1, next_at = now() + least(interval '1 day', interval '10 minutes' * power(2, least(f.tries, 10)))
      from (select x.id from public.gone_files x where x.next_at <= now() order by x.next_at, x.id
             limit greatest(1, least(p_max, 500)) for update skip locked) due
     where f.id = due.id
    returning f.id, f.store, f.path;
end $$;
create or replace function public.gone_files_done(p_ids bigint[]) returns void
language sql security definer set search_path = public as $$
  delete from public.gone_files where id = any(p_ids);
$$;

-- ---- the end of a group
-- The rows, and a note of every file they had. The files are read before the rows go and
-- removed only after. A report about anything in it keeps its own copy and its file, and a
-- strike hangs off the report, so both outlive this.
create or replace function public.end_group(gid bigint) returns void
language plpgsql security definer set search_path = public as $$
declare files jsonb; held text[];
begin
  select jsonb_agg(jsonb_build_object('store', f.store, 'path', f.path)) into files from (
    select case when p.video_store = 'r2' then 'r2' else 'proof' end as store, x.path
      from public.posts p cross join lateral (values (p.video_path),
             (case when p.video_path ~* '\.(mp4|mov|webm|m4v)$' then p.video_path || '.jpg' end)) x(path)
     where p.group_id = gid
    union select 'proof', p.legacy_video_path from public.posts p where p.group_id = gid
    union select 'r2', k from public.posts p cross join lateral public.extra_keys(p.extras) k where p.group_id = gid
    union select 'avatars', g.avatar_path from public.groups g where g.id = gid and g.avatar_path like 'g/' || gid || '/%'
    union select o.bucket_id, o.name from storage.objects o
           where (o.bucket_id = 'proof' and o.name like gid || '/%') or (o.bucket_id = 'avatars' and o.name like 'g/' || gid || '/%')) f
   where coalesce(f.path, '') <> '';
  update public.profiles set shown_groups = array_remove(shown_groups, gid) where gid = any(shown_groups);
  delete from public.groups where id = gid;
  -- Asked once the posts are gone, so what is still held is held by a report.
  held := array(select h from public.media_held(array(select f->>'path' from jsonb_array_elements(coalesce(files, '[]'::jsonb)) f)) h where h is not null);
  insert into public.gone_files (store, path)
    select f->>'store', f->>'path' from jsonb_array_elements(coalesce(files, '[]'::jsonb)) f
     where not (f->>'path' = any(held)) and not (regexp_replace(f->>'path', '\.jpg$', '') = any(held))
    on conflict do nothing;
end $$;

-- Whether anything in it is waiting on a moderator.
create or replace function public.group_under_review(gid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.reports r where r.resolved_at is null and r.what in ('post', 'comment', 'message')
    and (r.group_id = gid
      or (r.what = 'post' and exists (select 1 from public.posts p where p.id = r.thing_id and p.group_id = gid))
      or (r.what = 'comment' and exists (select 1 from public.comments c join public.posts p on p.id = c.post_id where c.id = r.thing_id and p.group_id = gid))
      or (r.what = 'message' and exists (select 1 from public.messages m where m.id = r.thing_id and m.group_id = gid))));
$$;

-- Something the notify function should know that no row is left to say.
create or replace function public.tell_notify(p_kind text, p_record jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare secret text := coalesce((select value from private.config where key = 'hook_secret'), '');
begin
  if secret = '' then raise warning 'tell_notify: no hook_secret in private.config, so % is not being sent', p_kind; return; end if;
  perform net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', secret),
    body    := jsonb_build_object('kind', p_kind, 'record', p_record));
end $$;

-- Leaving. The next owner, or the end of the group, is settled in the same transaction.
create or replace function public.leave_group(gid bigint) returns text
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); g public.groups;
begin
  if me is null then raise exception 'not signed in'; end if;
  select * into g from public.groups where id = gid for update;   -- two people leaving at once take turns
  if g.id is null or not public.is_member(gid) then raise exception 'you are not in that group'; end if;
  if not exists (select 1 from public.group_members where group_id = gid and user_id <> me) then
    if public.group_under_review(gid) then
      raise exception 'Something in this group is under review, so it can''t be deleted yet. Try again once that''s decided.' using errcode = 'P0001', hint = 'under_review';
    end if;
    perform public.end_group(gid);
    perform public.tell_notify('group_ended', jsonb_build_object('people', '[]'::jsonb));
    return 'deleted';
  end if;
  if g.created_by is null or g.created_by = me then perform public.hand_on_group(gid, me); end if;
  delete from public.group_members where group_id = gid and user_id = me;
  update public.profiles set shown_groups = array_remove(shown_groups, gid) where id = me and gid = any(shown_groups);
  return 'left';
end $$;
-- The only way out from here on: a member deleting their own row would leave a group with
-- nobody to answer for it. No version of the app ever did.
drop policy if exists "leave a group" on public.group_members;

create or replace function public.delete_group(gid bigint, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); g public.groups; them jsonb;
begin
  if me is null then raise exception 'not signed in'; end if;
  select * into g from public.groups where id = gid for update;
  if g.id is null or g.created_by is distinct from me then raise exception 'only the owner can delete a group'; end if;
  if lower(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g')) <> lower(regexp_replace(btrim(g.name), '\s+', ' ', 'g')) then
    raise exception 'That isn''t the group''s name.' using errcode = 'P0001', hint = 'wrong_name';
  end if;
  if public.group_under_review(gid) then
    raise exception 'Something in this group is under review, so it can''t be deleted yet. Try again once that''s decided.' using errcode = 'P0001', hint = 'under_review';
  end if;
  select coalesce(jsonb_agg(user_id), '[]'::jsonb) into them from public.group_members where group_id = gid and user_id <> me;
  perform public.end_group(gid);
  perform public.tell_notify('group_ended', jsonb_build_object('group_id', gid, 'name', g.name, 'by', me, 'people', them));
end $$;

-- Deleting an account is leaving every group: the ones with nobody else in them end, and
-- the ones it owned go to whoever is next. Never refused, whatever is under review: the
-- report keeps its copy.
create or replace function public.delete_account() returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); r record; ended boolean := false;
begin
  if uid is null then raise exception 'not signed in'; end if;
  for r in select g.id, g.created_by from public.groups g
            where g.created_by = uid or exists (select 1 from public.group_members m where m.group_id = g.id and m.user_id = uid)
            order by g.id for update of g loop
    if not exists (select 1 from public.group_members m where m.group_id = r.id and m.user_id <> uid) then
      perform public.end_group(r.id); ended := true;
    elsif r.created_by is null or r.created_by = uid then
      perform public.hand_on_group(r.id, uid);
    end if;
  end loop;
  begin update storage.objects set owner = null where owner = uid; exception when others then null; end;
  begin update storage.objects set owner_id = null where owner_id = uid::text; exception when others then null; end;
  delete from auth.users where id = uid;
  if ended then perform public.tell_notify('group_ended', jsonb_build_object('people', '[]'::jsonb)); end if;
end $$;

-- A block also ends a request between the two.
create or replace function public.block_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.friendships where a = least(new.by_user, new.user_id) and b = greatest(new.by_user, new.user_id);
  delete from public.invites where (from_user = new.by_user and to_user = new.user_id)
                               or (from_user = new.user_id and to_user = new.by_user);
  delete from public.join_requests r using public.groups g
   where g.id = r.group_id and r.status = 'open'
     and ((r.user_id = new.by_user and g.created_by = new.user_id) or (r.user_id = new.user_id and g.created_by = new.by_user));
  return new;
end $$;

do $$
declare f record;
  signed_in text[] := array['find_groups', 'groups_of_person', 'ask_to_join', 'cancel_join', 'join_requests_for_me',
                            'answer_join', 'leave_group', 'delete_group', 'delete_account'];
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = any(signed_in || array['findable', 'blocked_between', 'can_find_group',
              'group_card', 'finder', 'join_request_settled', 'group_owner_guard', 'hand_on_group', 'gone_files_due',
              'gone_files_done', 'end_group', 'group_under_review', 'tell_notify', 'block_cleanup']) loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
    if f.proname = any(signed_in) then execute format('grant execute on function %s to authenticated', f.sig); end if;
  end loop;
end $$;

-- ============================================================
-- v75 (decimals): safe to run on an existing project, and safe to run twice. Run it before
-- the app that posts them goes out, and redeploy `notify` and `wheelday` after it.
--
-- An amount and a goal can have up to two decimals: 3.25 miles towards 6.5. Every number
-- already there is the same number afterwards; only the kind of column it sits in changes.
--
-- A goal is kept as two numbers when it is not a whole one: {"metric", "target", "exact"},
-- where `exact` is the goal and `target` is it rounded up. Phones on the older app read
-- `target` and hand it to a widget that can only read whole numbers and goes blank on
-- anything else. They can also only post whole numbers, and for those, reaching 3.25 and
-- reaching 4 are the same thing. Everything in here goes by quota_target().
-- ============================================================
create or replace function public.quota_target(q jsonb) returns numeric
language sql immutable set search_path = public as $$
  select case when jsonb_typeof(q->'exact') = 'number' then (q->>'exact')::numeric else (q->>'target')::numeric end;
$$;

-- Whatever way a goal is written, it is kept that way. An older app editing the group sends
-- back `target` without `exact`: a goal it did not change keeps the decimals it had. The
-- newer one always sends `exact`, so 3.25 changed to 4 is told apart from 3.25 left alone.
create or replace function public.group_quotas_guard() returns trigger
language plpgsql set search_path = public as $$
declare q jsonb; o jsonb; n numeric; res jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(new.quotas) is distinct from 'array' then return new; end if;
  if tg_op = 'UPDATE' then
    if new.quotas is not distinct from old.quotas then return new; end if;
  end if;
  for q in select * from jsonb_array_elements(new.quotas) loop
    if jsonb_typeof(q) = 'object' and jsonb_typeof(q->'target') = 'number' then
      if tg_op = 'UPDATE' and not (q ? 'exact') and jsonb_typeof(old.quotas) = 'array' then
        select e into o from jsonb_array_elements(old.quotas) e
         where e->>'metric' = q->>'metric' and e->'target' = q->'target' and jsonb_typeof(e->'exact') = 'number' limit 1;
        if found then q := q || jsonb_build_object('exact', o->'exact'); end if;
      end if;
      n := trim_scale(round(public.quota_target(q), 2));
      if n = trunc(n) then q := (q - 'exact') || jsonb_build_object('target', n);
      else q := q || jsonb_build_object('target', ceil(n), 'exact', n); end if;
    end if;
    res := res || jsonb_build_array(q);
  end loop;
  new.quotas := res;
  return new;
end $$;
drop trigger if exists groups_quotas_guard on public.groups;
create trigger groups_quotas_guard before insert or update of quotas on public.groups
  for each row execute function public.group_quotas_guard();

do $$ begin
  if (select data_type from information_schema.columns where table_schema = 'public' and table_name = 'posts' and column_name = 'amount') <> 'numeric' then
    alter table public.posts alter column amount type numeric using amount::numeric;
  end if;
  if (select data_type from information_schema.columns where table_schema = 'public' and table_name = 'flags' and column_name = 'amount') <> 'numeric' then
    alter table public.flags alter column amount type numeric using amount::numeric;
  end if;
end $$;
-- Two decimals at most, and no bigger than it could be before (which also keeps out NaN).
alter table public.posts drop constraint if exists posts_amount_two_places;
alter table public.posts add constraint posts_amount_two_places check (amount = round(amount, 2) and amount <= 2147483647);
alter table public.flags drop constraint if exists flags_amount_positive;
alter table public.flags add constraint flags_amount_positive check (amount > 0 and amount = round(amount, 2) and amount <= 2147483647);

drop function if exists public.quota_owed(bigint, uuid, date);
create or replace function public.quota_owed(p_group bigint, p_user uuid, p_day date)
returns TABLE(metric text, owed numeric, nag text)
language plpgsql
stable
set search_path = public
as $$
declare g public.groups;
begin
  select * into g from public.groups where id = p_group;
  if not found then return; end if;
  if g.schedule in ('monthly', 'yearly') then
    if p_day < public.period_end(g.schedule, p_day) - 2 then return; end if;
    return query
      select x.m, trim_scale(x.left_to_do), 'period'::text from (
        select q->>'metric' as m, public.quota_target(q)
               - public.done_between(p_group, p_user, q->>'metric', public.period_start(g.schedule, p_day), p_day) as left_to_do
          from jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q) x
       where x.left_to_do > 0;
    return;
  end if;
  if not public.goal_due(p_group, p_user, p_day) then return; end if;
  return query
    select x.m, trim_scale(x.left_to_do), 'day'::text from (
      select q->>'metric' as m, public.quota_target(q) - public.done_between(p_group, p_user, q->>'metric', p_day, p_day) as left_to_do
        from jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q) x
     where x.left_to_do > 0;
end $$;

create or replace function public.goal_done(p_user uuid, p_day date)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1 from public.group_members gm join public.groups g on g.id = gm.group_id
     where gm.user_id = p_user
       and jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
       and (g.schedule not in ('monthly', 'yearly')
            or exists (select 1 from public.posts po where po.group_id = g.id and po.user_id = p_user
                         and po.day = p_day and po.removed_at is null))
       and not exists (
         select 1 from jsonb_array_elements(g.quotas) q
          where public.done_between(g.id, p_user, q->>'metric',
                  case when g.schedule in ('monthly', 'yearly') then public.period_start(g.schedule, p_day) else p_day end,
                  p_day) < public.quota_target(q)));
$$;

create or replace function public.week_hits_before(p_group bigint, p_user uuid, p_day date)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::int
    from public.groups g, generate_series(public.period_start('weekly', p_day), p_day - 1, interval '1 day') d
   where g.id = p_group and jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
     and not exists (select 1 from jsonb_array_elements(g.quotas) q
                      where public.done_between(p_group, p_user, q->>'metric', d::date, d::date) < public.quota_target(q));
$$;

create or replace function public.challenge_day_count(p_spin bigint, p_today date)
returns integer
language sql
stable
set search_path = public
as $$
  with s as (
    select sp.id, sp.user_id, sp.cycle, w.every_days, w.starts_on, g.quotas, g.schedule
      from public.spins sp
      join public.wheels w on w.id = sp.wheel_id
      join public.groups g on g.id = w.group_id
     where sp.id = p_spin
  ), span as (
    select s.*, (s.starts_on + (s.cycle * s.every_days))::date as c0,
                least((s.starts_on + ((s.cycle + 1) * s.every_days - 1))::date, p_today) as c1
      from s
  ), d as (
    select span.*, gs::date as day
      from span, lateral generate_series(span.c0, span.c1, interval '1 day') gs
     where span.c1 >= span.c0
  )
  select count(*)::int from d
   where jsonb_array_length(coalesce(d.quotas, '[]'::jsonb)) > 0
     and not exists (
       select 1 from jsonb_array_elements(d.quotas) q
        where coalesce((
                select sum(public.post_counted(po.id, po.amount)) from public.posts po
                 where po.spin_id = d.id and po.user_id = d.user_id and po.day = d.day
                   and po.metric = q->>'metric' and po.removed_at is null
              ), 0) < case when d.schedule in ('monthly', 'yearly') then 1 else public.quota_target(q) end);
$$;

create or replace function public.day_streak(p_user uuid, p_today date)
returns integer
language plpgsql
stable
set search_path = public
as $$
declare
  first_day date; z int; i int; d date; g record; zone text;
  posted date[]; good date[]; covered date[]; made date[]; months text[];
  is_good boolean[]; is_covered boolean[]; is_due boolean[]; is_going boolean[];
  going boolean; due boolean; wk date; n int := 0; kept int := 0;
begin
  select case when p.tz in (select name from pg_timezone_names) then p.tz else 'UTC' end into zone
    from public.profiles p where p.id = p_user;
  -- Nothing counts before the first day anything was posted, so that is as far back as it looks.
  select min(po.day) into first_day from public.posts po
    join public.group_members gm on gm.group_id = po.group_id and gm.user_id = p_user
   where po.user_id = p_user and po.day <= p_today and po.removed_at is null;
  if first_day is null then return 0; end if;
  z := p_today - first_day + 1;
  is_good := array_fill(false, array[z]); is_covered := is_good; is_due := is_good; is_going := is_good;

  for g in
    select gr.id, gr.quotas, gr.schedule in ('daily', 'days') as by_day, gr.schedule, gr.per_week,
           case when gr.schedule = 'days' and array_length(gr.active_days, 1) > 0 then gr.active_days end as on_days,
           (coalesce(gm.joined_at, gr.created_at) at time zone coalesce(zone, 'UTC'))::date as start
      from public.group_members gm join public.groups gr on gr.id = gm.group_id
     where gm.user_id = p_user
  loop
    -- The days anything was posted that the group did not throw out whole.
    select coalesce(array_agg(distinct po.day), '{}') into posted from public.posts po
     where po.group_id = g.id and po.user_id = p_user and po.removed_at is null
       and not exists (select 1 from public.flags f where f.post_id = po.id and f.outcome = 'upheld' and f.amount is null);
    good := posted; covered := '{}'; made := '{}';
    if g.by_day or g.schedule = 'weekly' then
      -- The days the day's quota was met.
      select coalesce(array_agg(x), '{}') into made from unnest(posted) x
       where not exists (select 1 from jsonb_array_elements(g.quotas) q
                          where public.done_between(g.id, p_user, q->>'metric', x, x) < public.quota_target(q));
    end if;
    if g.by_day then
      select coalesce(array_agg(x), '{}') into good from unnest(made) x where not public.wheel_broke(g.id, p_user, x, p_today);
      -- This group's own pass: the first day of each month it was due and not done.
      months := '{}';
      for i in greatest(coalesce(g.start + 1 - p_today, -400), -400) .. -1 loop
        d := p_today + i;
        continue when g.on_days is not null and not (extract(dow from d)::int = any (g.on_days));
        continue when d = any (good) or to_char(d, 'YYYY-MM') = any (months);
        months := months || to_char(d, 'YYYY-MM'); covered := covered || d;
      end loop;
    end if;

    going := false;
    for i in 1 .. z loop
      d := first_day + i - 1;
      continue when d < g.start;
      if g.on_days is not null and not (extract(dow from d)::int = any (g.on_days)) then
        if going then is_going[i] := true; end if;      -- its day off, with its streak going
        continue;
      end if;
      if d = any (good) then is_good[i] := true; going := true; continue; end if;
      continue when d = g.start;                         -- the day they joined counts only if they did it
      if g.by_day then
        if d = any (covered) then is_covered[i] := true; else is_due[i] := true; going := false; end if;
      elsif g.schedule = 'weekly' then
        wk := public.period_start('weekly', d);
        n := (select count(*) from unnest(made) x where x between wk and d);
        due := coalesce(g.per_week, 3) - n > 0 and wk + 7 - d <= coalesce(g.per_week, 3) - n;
        if due then
          if d < p_today then is_due[i] := true; end if;
        elsif not is_good[i] and not is_going[i]
          and not exists (select 1 from generate_series(wk, d, interval '1 day') e where public.wheel_broke(g.id, p_user, e::date, p_today))
          and (n >= coalesce(g.per_week, 3)
            or ((g.start is null or g.start < wk)
                and (select count(*) from unnest(made) x where x between wk - 7 and wk - 1) >= coalesce(g.per_week, 3)
                and not exists (select 1 from generate_series(wk - 7, wk - 1, interval '1 day') e where public.wheel_broke(g.id, p_user, e::date, p_today))))
        then is_going[i] := true;
        end if;
      elsif d < p_today and d = public.period_end(g.schedule, d) then
        -- A month or a year is missed on its last day, unless it was made before it.
        if exists (select 1 from jsonb_array_elements(g.quotas) q
                    where public.done_between(g.id, p_user, q->>'metric', public.period_start(g.schedule, d), d - 1) < public.quota_target(q))
        then is_due[i] := true; end if;
      end if;
    end loop;
  end loop;

  -- Back from today, or from yesterday while today is still going. A covered day only
  -- carries a run, so the count stops at the earliest day that was done.
  n := 0;
  for i in reverse z .. 1 loop
    continue when i = z and not is_good[i];
    if is_good[i] then n := n + 1; kept := n;
    elsif is_covered[i] then n := n + 1;
    elsif is_due[i] and not is_going[i] then exit;
    end if;
  end loop;
  return kept;
end $$;

create or replace function public.wheel_broke(p_group bigint, p_user uuid, p_day date, p_today date)
returns boolean
language sql
stable
set search_path = public
as $$
  select p_day < p_today and exists (
    select 1
      from public.wheels w
      join public.groups g on g.id = w.group_id
      left join public.spins sp on sp.wheel_id = w.id and sp.user_id = p_user and sp.cycle = public.wheel_cycle(w, p_day)
     where w.group_id = p_group and w.active and w.breaks_streak and p_day >= w.starts_on
       and w.starts_on + ((public.wheel_cycle(w, p_day) + 1) * w.every_days - 1) = p_day
       and (sp.id is null or (not sp.sat_out and public.challenge_required(sp.id) > (
         -- The days whose posts with this very challenge met the day's quota on their own.
         select count(*) from generate_series(p_day - w.every_days + 1, p_day, interval '1 day') d
          where jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0
            and not exists (
              select 1 from jsonb_array_elements(g.quotas) q
               where coalesce((
                       select sum(public.post_counted(po.id, po.amount)) from public.posts po
                        where po.group_id = g.id and po.user_id = p_user and po.spin_id = sp.id and po.day = d::date
                          and po.metric = q->>'metric' and po.removed_at is null
                          and po.challenge = coalesce(nullif(sp.challenge_override, ''),
                                (select nullif(r->>'value', public.borrow_slice()) from jsonb_array_elements(sp.results) r
                                  where r->>'kind' = 'challenge' limit 1), '')), 0)
                     < case when g.schedule in ('monthly', 'yearly') then 1 else public.quota_target(q) end)))));
$$;

create or replace function public.group_owing(p_group bigint, p_now timestamp with time zone DEFAULT now())
returns TABLE(user_id uuid)
language sql
stable
set search_path = public
as $$
  select x.user_id from (
    select gm.user_id, g.schedule, g.quotas, coalesce(g.per_week, 3) as per_week,
           case when g.schedule = 'days' then public.goal_due(g.id, gm.user_id, t.d) else true end as asked,
           t.d, public.period_start(case when g.schedule in ('monthly', 'yearly') then g.schedule end, t.d) as since
      from public.group_members gm
      join public.groups g on g.id = gm.group_id
      join public.profiles p on p.id = gm.user_id
      cross join lateral (select (p_now at time zone case when p.tz in (select name from pg_timezone_names) then p.tz else 'UTC' end)::date as d) t
     where gm.group_id = p_group) x
   where x.asked
     and exists (select 1 from jsonb_array_elements(coalesce(x.quotas, '[]'::jsonb)) q
                  where public.done_between(p_group, x.user_id, q->>'metric', x.since, x.d) < public.quota_target(q))
     and (x.schedule <> 'weekly' or public.week_hits_before(p_group, x.user_id, x.d) < x.per_week);
$$;

drop function if exists public.award_top(bigint, date, date);
create or replace function public.award_top(p_group bigint, p_from date, p_to date)
returns TABLE(user_id uuid, amount numeric, metric text)
language sql
stable security definer
set search_path = public
as $$
  with m as (
    select g.quotas->0->>'metric' as metric from public.groups g where g.id = p_group
  ), c as (
    select po.user_id, trim_scale(public.post_counted(po.id, po.amount)) as amount, po.metric
      from public.posts po join m on po.metric = m.metric
     where po.group_id = p_group and po.day between p_from and p_to
       and po.removed_at is null
       and exists (select 1 from public.group_members gm where gm.group_id = p_group and gm.user_id = po.user_id)
  )
  select distinct c.user_id, c.amount, c.metric from c
   where c.amount > 0 and c.amount = (select max(c2.amount) from c c2);
$$;

drop function if exists public.day_notices_now(timestamptz);
create or replace function public.day_notices_now(p_now timestamp with time zone DEFAULT now())
returns TABLE(user_id uuid, kind text, hours integer, group_name text, others integer, mates integer, line text, done integer, needs integer, unit text, days_left integer, since_days integer, award_month date, award_leaders text[], award_amount numeric, award_metric text, award_groups integer, streak integer)
language sql
security definer
set search_path = public
as $$
  with folk as (
    select p.id, coalesce(nullif(p.tz, ''), 'UTC') as zone, p.created_at
      from public.profiles p
     where coalesce(nullif(p.tz, ''), 'UTC') in (select name from pg_timezone_names)
       and exists (select 1 from public.group_members gm where gm.user_id = p.id)
  ), whenIs as (
    select id, zone, created_at,
           (p_now at time zone zone)::date as day,
           extract(hour from (p_now at time zone zone))::int as hr
      from folk
  ), plan0 as (
    select w.*,
           public.slot_hour(w.id, w.day) as slot,
           public.lastcall_hour(public.slot_hour(w.id, w.day)) as lc,
           public.night_hour(w.id, w.day) as nh,
           (w.created_at < p_now - interval '3 days'
            and not exists (select 1 from public.posts po
                             where po.user_id = w.id and po.day > w.day - 3 and po.removed_at is null)) as lapsed
      from whenIs w
  ), plan as (
    select p.*, exists (select 1 from public.group_members gm
                         where gm.user_id = p.id and public.goal_due(gm.group_id, p.id, p.day)) as daydue
      from plan0 p
  ), owed as (
    select pl.id as uid, pl.day, g.id as gid, g.name as gname, g.schedule, o.metric, o.owed, o.nag
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
      cross join lateral public.quota_owed(g.id, pl.id, pl.day) o
  ), behind as (
    select uid, day, string_agg(distinct owed::text || ' ' || metric, ', ') as line
      from owed where nag = 'day' group by uid, day
  ), periodic as (
    -- One a stretch: not again if one went in the last three days, whichever group it named.
    select distinct on (o.uid) o.uid, o.day, o.gname,
           case o.schedule when 'yearly' then 'year' else 'month' end as unit,
           (public.period_end(o.schedule, o.day) - o.day + 1)::int as days_left,
           (select string_agg(o2.owed::text || ' ' || o2.metric, ', ' order by o2.metric)
              from owed o2 where o2.uid = o.uid and o2.gid = o.gid and o2.nag = 'period') as line
      from owed o
     where o.nag = 'period'
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = o.uid and r.kind = 'period' and r.day > o.day - 3)
     order by o.uid, public.period_end(o.schedule, o.day), o.gname
  ), closing as (
    select pl.id as uid, pl.day, w.name as wname,
           public.challenge_day_count(sp.id, pl.day) as done,
           public.challenge_required(sp.id) as needs
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.wheels w on w.group_id = gm.group_id and w.active
      join public.spins sp on sp.wheel_id = w.id and sp.user_id = pl.id
                          and sp.cycle = public.wheel_cycle(w, pl.day)
     where not sp.sat_out
       and (w.starts_on + ((sp.cycle + 1) * w.every_days - 1))::date = pl.day
  ), closingNow as (
    select distinct on (uid) uid, day, wname, done, needs
      from closing where done < needs order by uid, needs - done desc, wname
  ), prize0 as (
    -- The month's awards (v64). At the hour the window would open, in each group of two or
    -- more: on the 1st, last month's are in; with three days of the month left (today
    -- counted), whoever leads Most in one video so far is there to be beaten.
    select pl.id as uid, pl.day, g.id as gid, g.name as gname,
           case when extract(day from pl.day) = 1 then 'awards' else 'beat' end as pkind,
           case when extract(day from pl.day) = 1 then (pl.day - interval '1 month')::date
                else date_trunc('month', pl.day)::date end as mfrom
      from plan pl
      join public.group_members gm on gm.user_id = pl.id
      join public.groups g on g.id = gm.group_id
     where pl.hr = pl.slot
       and (extract(day from pl.day) = 1 or public.period_end('monthly', pl.day) - pl.day = 2)
       and (select count(*) from public.group_members m2 where m2.group_id = g.id) >= 2
  ), prize1 as (
    select p0.*, t.leaders, t.leader_ids, t.amount, t.metric
      from prize0 p0
      cross join lateral (
        select array_agg(coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')
                         order by coalesce(nullif(pr.display_name, ''), pr.username, 'Someone')) as leaders,
               array_agg(a.user_id) as leader_ids, max(a.amount) as amount, max(a.metric) as metric
          from public.award_top(p0.gid, p0.mfrom, case when p0.pkind = 'awards' then p0.day - 1 else p0.day end) a
          join public.profiles pr on pr.id = a.user_id
      ) t
     where t.amount is not null
       -- Last month's are in only for somebody who was in the group before it closed.
       and (p0.pkind = 'beat' or exists (select 1 from public.group_members gm
                                          where gm.group_id = p0.gid and gm.user_id = p0.uid
                                            and coalesce(gm.joined_at, '-infinity'::timestamptz) < p0.day))
       -- Somebody to beat is for everybody else, and never names somebody blocked either way.
       and (p0.pkind = 'awards' or (not (p0.uid = any(t.leader_ids))
            and not exists (select 1 from public.blocks b
                             where (b.by_user = p0.uid and b.user_id = any(t.leader_ids))
                                or (b.user_id = p0.uid and b.by_user = any(t.leader_ids)))))
  ), prize as (
    -- One a person, however many groups: the biggest number, then the oldest group.
    select distinct on (uid) uid, day, pkind, gname, mfrom, leaders, amount, metric,
           (count(*) over (partition by uid))::int as ngroups
      from prize1
     order by uid, amount desc, gid
  ), want as (
    select id, day, 'lapsed'::text as kind, 0 as hours from plan where hr = slot and lapsed and daydue
    union all
    select pl.id, pl.day, 'period'::text, 24 - pl.slot from plan pl
      join periodic pe on pe.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
    union all
    select pl.id, pl.day, pz.pkind, 24 - pl.slot from plan pl
      join prize pz on pz.uid = pl.id
     where pl.hr = pl.slot and not (pl.lapsed and pl.daydue)
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
    union all
    select pl.id, pl.day, 'open'::text, 24 - pl.slot from plan pl
     where pl.hr = pl.slot and pl.daydue and not pl.lapsed
       and not exists (select 1 from periodic pe where pe.uid = pl.id)
       and not exists (select 1 from prize pz where pz.uid = pl.id)
    union all
    select pl.id, pl.day, 'challenge'::text, 24 - pl.hr from plan pl
      join closingNow c on c.uid = pl.id where pl.hr = pl.lc and not pl.lapsed
    union all
    -- The night one (v71): at 20:00 or 21:00 where they are, never beside a lapsed or a
    -- challenge notice the same day, even one that went out at another hour.
    select pl.id, pl.day, 'lastcall'::text, 24 - pl.hr from plan pl
      join behind b on b.uid = pl.id
     where pl.hr = pl.nh and not pl.lapsed
       and not exists (select 1 from closingNow c where c.uid = pl.id)
       and not exists (select 1 from public.day_reminders r
                        where r.user_id = pl.id and r.day = pl.day and r.kind in ('lapsed', 'challenge'))
  ), pick as (
    select w.id, w.day, w.kind, w.hours, x.gname, x.others, x.mates,
           case when w.kind = 'period' then pe.line else b.line end as line,
           c.done, c.needs, c.wname, pe.gname as pgname, pe.unit, pe.days_left,
           pz.gname as zgname, pz.mfrom, pz.leaders, pz.amount as zamount, pz.metric as zmetric, pz.ngroups
      from want w
      left join behind b on b.uid = w.id and b.day = w.day
      left join closingNow c on c.uid = w.id and c.day = w.day
      left join periodic pe on pe.uid = w.id and w.kind = 'period'
      left join prize pz on pz.uid = w.id and w.kind in ('awards', 'beat')
      -- The group a message names is one that needs something today.
      left join lateral (
        select g.name as gname,
               count(*) filter (where exists (
                 select 1 from public.posts po
                  where po.group_id = g.id and po.user_id = gm2.user_id and po.day = w.day and po.removed_at is null)) as others,
               count(*) as mates
          from public.group_members gm
          join public.groups g on g.id = gm.group_id
          join public.group_members gm2 on gm2.group_id = g.id and gm2.user_id <> w.id
         where gm.user_id = w.id and public.goal_due(g.id, w.id, w.day)
         group by g.id, g.name
         order by 2 desc, g.id
         limit 1
      ) x on true
  ), claimed as (
    insert into public.day_reminders (user_id, day, kind)
    select id, day, kind from pick
    on conflict do nothing
    returning day_reminders.user_id as uid, day_reminders.kind as k
  )
  select p.id, p.kind, p.hours,
         coalesce(nullif(p.wname, ''), case when p.kind = 'period' then p.pgname when p.kind in ('awards', 'beat') then p.zgname end, p.gname, ''),
         coalesce(p.others, 0)::int, coalesce(p.mates, 0)::int,
         coalesce(p.line, ''), coalesce(p.done, 0)::int, coalesce(p.needs, 0)::int,
         coalesce(p.unit, ''), coalesce(p.days_left, 0)::int,
         -- How long it has really been, for a lapsed notice only: the days back from today, on
         -- their own clock, to their last post that still stands. Asked here rather than for
         -- everybody up in plan, so it is one lookup per lapsed person and not one per person.
         -- Null for somebody who has never posted.
         case when p.kind = 'lapsed' then
           (p.day - (select max(po.day) from public.posts po
                      where po.user_id = p.id and po.day <= p.day and po.removed_at is null))::int end,
         p.mfrom, p.leaders, p.zamount, p.zmetric, p.ngroups,
         -- Their own day streak, for the night one only: one count per person it goes to.
         case when p.kind = 'lastcall' then public.day_streak(p.id, p.day) end
    from pick p join claimed c on c.uid = p.id and c.k = p.kind;
$$;

drop function if exists public.held_posts();
create or replace function public.held_posts()
returns TABLE(id bigint, group_id bigint, user_id uuid, day date, metric text, amount numeric, spin_id bigint, challenge text, created_at timestamp with time zone)
language sql
stable security definer
set search_path = public
as $$
  select p.id, p.group_id, p.user_id, p.day, p.metric, p.amount, p.spin_id, p.challenge, p.created_at
    from public.posts p
   where p.hidden_at is not null and p.removed_at is null and p.user_id <> auth.uid() and public.is_member(p.group_id);
$$;

create or replace function public.flag_open_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare zone text; nine timestamptz; whole numeric;
begin
  select coalesce(nullif(pr.tz, ''), 'UTC'), p.amount into zone, whole
    from public.posts p join public.profiles pr on pr.id = p.user_id where p.id = new.post_id;
  begin
    nine := ((now() at time zone zone)::date + time '21:00') at time zone zone;
  exception when others then
    nine := ((now() at time zone 'UTC')::date + time '21:00') at time zone 'UTC';
  end;
  new.by_user := auth.uid();
  new.created_at := now();
  new.outcome := null; new.closed_at := null;
  if new.amount is not null and (whole is null or new.amount >= whole) then new.amount := null; end if;
  new.closes_at := greatest(nine, now() + interval '30 minutes');
  return new;
end $$;

-- Dropped and made again, so who may call them is said again. The same as before.
revoke execute on function public.quota_owed(bigint, uuid, date) from public, anon, authenticated;
revoke execute on function public.award_top(bigint, date, date) from public, anon, authenticated;
revoke execute on function public.day_notices_now(timestamptz) from public, anon, authenticated;
revoke execute on function public.held_posts() from public, anon;
grant execute on function public.quota_owed(bigint, uuid, date), public.award_top(bigint, date, date), public.day_notices_now(timestamptz) to service_role;
grant execute on function public.held_posts() to authenticated, service_role;

-- ============================================================
-- v76 (@mentions): safe to run on an existing project, and safe to run twice.
--
-- "@maya" in a comment or a group's chat names somebody, and "@everyone" names the group.
-- Who was named is worked out here, from the words themselves and who is in the group, and
-- never from anything a phone says. notify asks once per comment or message, and again when
-- one is edited, and only the people new since the last time are pushed.
-- ============================================================
create table if not exists public.mentions (
  id bigint generated always as identity primary key,
  what text not null check (what in ('comment', 'message')),
  thing_id bigint not null,
  group_id bigint not null references public.groups on delete cascade,
  by_user uuid not null references public.profiles on delete cascade,
  -- Null is the @everyone itself, kept so it can be counted; a person is a row of their own.
  user_id uuid references public.profiles on delete cascade,
  created_at timestamptz not null default now()
);
create unique index if not exists mentions_once on public.mentions (what, thing_id, user_id) nulls not distinct;
create index if not exists mentions_everyone on public.mentions (by_user, group_id, created_at) where user_id is null;
create index if not exists mentions_user on public.mentions (user_id);
create index if not exists mentions_group on public.mentions (group_id);
-- No policies on purpose: nobody reads or writes this but the function below.
alter table public.mentions enable row level security;
revoke all on public.mentions from anon, authenticated;

-- The names in a line, in small letters. An address is not a mention, and neither is a link
-- to somebody's page somewhere else: what comes before the @ has to be the start of the line
-- or something that is not part of a word, and what comes after the name has to end it.
create or replace function public.names_in(body text) returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(distinct m[1]), '{}')
    from regexp_matches(lower(coalesce(body, '')), '(?:^|[^[:alnum:]_@/+])@([a-z0-9_]{3,20})(?![[:alnum:]_@]|\.[[:alnum:]])', 'g') m;
$$;

-- Everybody one comment or message names, who can see it, and whether that is news (`fresh`):
-- somebody already told about this same line is not told again when it is edited.
--   Blocked, either way round, is never named to the other.
--   By name gets through a muted group. @everyone does not, and works three times a day for
-- each person in each group, on that person's own clock; after that it is just a word.
create or replace function public.take_mentions(p_what text, p_id bigint)
returns table (user_id uuid, fresh boolean)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare by_whom uuid; gid bigint; line text; said text[]; everyone boolean := false; zone text; midnight timestamptz;
begin
  if p_what = 'comment' then
    select c.user_id, p.group_id, c.body into by_whom, gid, line
      from comments c join posts p on p.id = c.post_id
     where c.id = p_id and c.removed_at is null and c.hidden_at is null and p.removed_at is null and p.hidden_at is null;
  elsif p_what = 'message' then
    select m.user_id, m.group_id, m.body into by_whom, gid, line
      from messages m where m.id = p_id and m.group_id is not null and m.removed_at is null and m.hidden_at is null;
  end if;
  if gid is null then return; end if;
  said := names_in(line);
  if cardinality(said) = 0 then return; end if;
  -- Two at once from one person cannot both be the third @everyone.
  perform pg_advisory_xact_lock(hashtextextended('mentions:' || by_whom || ':' || gid, 0));
  delete from mentions x where x.group_id = gid and x.created_at < now() - interval '7 days';

  if 'everyone' = any (said) then
    select z.name into zone from profiles p join pg_timezone_names z on z.name = p.tz where p.id = by_whom;
    zone := coalesce(zone, 'UTC');
    midnight := date_trunc('day', now() at time zone zone) at time zone zone;
    everyone := exists (select 1 from mentions x where x.what = p_what and x.thing_id = p_id and x.user_id is null)
      or (select count(*) from mentions x where x.by_user = by_whom and x.group_id = gid and x.user_id is null and x.created_at >= midnight) < 3;
    if everyone then
      insert into mentions (what, thing_id, group_id, by_user, user_id) values (p_what, p_id, gid, by_whom, null) on conflict do nothing;
    end if;
  end if;

  return query
  with named as (
    select gm.user_id from group_members gm join profiles p on p.id = gm.user_id
     where gm.group_id = gid and gm.user_id <> by_whom and not blocked_between(gm.user_id, by_whom)
       and (p.username = any (said) or (everyone and not coalesce(gm.muted, false)))
  ), added as (
    insert into mentions (what, thing_id, group_id, by_user, user_id)
    select p_what, p_id, gid, by_whom, n.user_id from named n
    on conflict do nothing returning mentions.user_id
  )
  select n.user_id, exists (select 1 from added a where a.user_id = n.user_id) from named n;
end $$;
revoke all on function public.names_in(text) from public, anon, authenticated;
revoke all on function public.take_mentions(text, bigint) from public, anon, authenticated;
grant execute on function public.names_in(text), public.take_mentions(text, bigint) to service_role;

-- An edit is only worth a call when the words changed and there is a name in them.
drop trigger if exists comments_edited_notify on public.comments;
create trigger comments_edited_notify after update of body on public.comments
  for each row when (new.body is distinct from old.body and new.body like '%@%')
  execute function public.notify_hook('comment_edited');
drop trigger if exists messages_edited_notify on public.messages;
create trigger messages_edited_notify after update of body on public.messages
  for each row when (new.group_id is not null and new.body is distinct from old.body and new.body like '%@%')
  execute function public.notify_hook('message_edited');

-- ============================================================
-- v77 (the night countdown without opening the app): safe to run on an existing project, and
-- safe to run twice. Run it before the app that goes with it, and redeploy `liveactivity`
-- BEFORE running it: an older one would send a 'start' row to Apple as an update.
--
-- From iOS 17.2 an app can be given a token that starts a card, not only one that changes a
-- card already up. The app saves it here, one row a phone, and at 22:15 where the person is
-- the server starts the card itself, under the rules the app has always gone by: something
-- due today, nothing finished today, and the countdown switched on (off, there is no row).
--
-- Never two cards: a row is good for one start a day, and a card the app started itself uses
-- up that day too (live_activity_mark). If both happen in the same second, the phone keeps
-- one and ends the other (QuotaCountdown.swift).
--
-- The card this starts has a token of its own, which the phone hands back so the card can be
-- made louder and taken away. The app may not be open then, so it cannot be signed in: it
-- answers with a key this gave it, which can do that one thing for that one phone.
-- An app from before this has no row, and nothing changes for it.
-- ============================================================

create table if not exists public.live_activity_starts (
  phone text primary key check (length(phone) between 8 and 64),     -- made up by the app, on the phone
  user_id uuid not null references public.profiles on delete cascade,
  token text not null check (length(token) between 16 and 400),
  tz text not null check (length(tz) <= 64),
  key uuid not null default gen_random_uuid(),
  endpoint text check (length(endpoint) <= 1000),
  started_day date,                -- the last day a card went up on this phone, whoever put it there
  state jsonb not null default '{}'::jsonb,                          -- what that card said
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists live_activity_starts_user on public.live_activity_starts (user_id);
create unique index if not exists live_activity_starts_key on public.live_activity_starts (key);
-- Nobody reads or writes it but the functions below.
alter table public.live_activity_starts enable row level security;
revoke all on table public.live_activity_starts from public, anon, authenticated;
grant all on table public.live_activity_starts to service_role;

-- Which phone a card is on. Empty for one from an older app.
alter table public.live_activity_tokens add column if not exists phone text;

-- The app's own: this phone may be sent a card. A phone is one person's at a time, so
-- whoever had it before, or had this token, does not any more.
create or replace function public.save_countdown_start(p_phone text, p_token text, p_tz text, p_endpoint text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); k uuid;
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  begin perform now() at time zone p_tz; exception when others then raise exception 'not a time zone' using errcode = '22023'; end;
  delete from public.live_activity_starts s where s.token = p_token and s.phone <> p_phone;
  if (select count(*) from public.live_activity_starts s where s.user_id = me and s.phone <> p_phone) >= 10 then
    delete from public.live_activity_starts s where s.phone =
      (select x.phone from public.live_activity_starts x where x.user_id = me and x.phone <> p_phone order by x.updated_at limit 1);
  end if;
  insert into public.live_activity_starts as s (phone, user_id, token, tz, endpoint) values (p_phone, me, p_token, p_tz, p_endpoint)
  on conflict (phone) do update set token = excluded.token, tz = excluded.tz, endpoint = excluded.endpoint, updated_at = now(),
    key = case when s.user_id = excluded.user_id then s.key else gen_random_uuid() end,
    started_day = case when s.user_id = excluded.user_id then s.started_day end,
    user_id = excluded.user_id
  returning s.key into k;
  return k;
end $$;

-- Switched off, or signed out. Whoever's it was: the phone says it, and only it knows its name.
create or replace function public.drop_countdown_start(p_phone text) returns void
language sql security definer set search_path = public as $$
  delete from public.live_activity_starts where phone = p_phone and auth.uid() is not null;
$$;

-- The phone's own, with nobody signed in: the token of the card that was started on it, or
-- its new start token. The key is the only thing asked for, and a wrong one says nothing.
create or replace function public.countdown_card(p_key uuid, p_id text, p_token text, p_deadline double precision)
returns boolean language plpgsql security definer set search_path = public as $$
declare s public.live_activity_starts; mid timestamptz;
begin
  select * into s from public.live_activity_starts where key = p_key;
  if s.phone is null or s.started_day is null then return false; end if;
  mid := (s.started_day + 1)::timestamp at time zone s.tz;
  -- Only the card this evening is for.
  if p_deadline is null or abs(extract(epoch from mid) - p_deadline) > 1 or mid < now() then return false; end if;
  insert into public.live_activity_tokens as t (activity_id, user_id, token, deadline, day, tz, state, endpoint, phone)
    values (p_id, s.user_id, p_token, mid, s.started_day, s.tz, s.state, s.endpoint, s.phone)
  on conflict (activity_id) do update set token = excluded.token, updated_at = now() where t.user_id = excluded.user_id;
  return true;
end $$;
create or replace function public.countdown_start_token(p_key uuid, p_token text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.live_activity_starts set token = p_token, updated_at = now() where key = p_key;
  return found;
end $$;

-- A card is up on this phone today, so none is started from here.
create or replace function public.live_activity_mark() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.phone is not null then
    update public.live_activity_starts set started_day = new.day
     where phone = new.phone and user_id = new.user_id and started_day is distinct from new.day;
  end if;
  return new;
end $$;
drop trigger if exists live_activity_mark on public.live_activity_tokens;
create trigger live_activity_mark after insert or update of phone, day on public.live_activity_tokens
  for each row execute function public.live_activity_mark();

-- Whether today needs anything from somebody in a group: dueToday in index.html. A month or
-- a year does on its last day, unless it was already made before it.
create or replace function public.goal_due_today(p_group bigint, p_user uuid, p_day date) returns boolean
language sql stable set search_path = public as $$
  select case when g.schedule in ('monthly', 'yearly') then
      p_day = public.period_end(g.schedule, p_day)
      and exists (select 1 from jsonb_array_elements(coalesce(g.quotas, '[]'::jsonb)) q
                   where public.done_between(g.id, p_user, q->>'metric', public.period_start(g.schedule, p_day), p_day - 1) < public.quota_target(q))
    else public.goal_due(g.id, p_user, p_day) end
    from public.groups g where g.id = p_group;
$$;

-- What the card says for somebody, or null if there is not to be one: todayForPhone.
create or replace function public.countdown_says(p_user uuid, p_day date) returns jsonb
language plpgsql stable set search_path = public as $$
declare owing bigint[]; words text; who text[]; s date;
begin
  if public.goal_done(p_user, p_day) then return null; end if;
  select array_agg(gm.group_id order by gm.group_id) into owing from public.group_members gm join public.groups g on g.id = gm.group_id
   where gm.user_id = p_user and jsonb_array_length(coalesce(g.quotas, '[]'::jsonb)) > 0 and public.goal_due_today(gm.group_id, p_user, p_day);
  if owing is null then return null; end if;
  select case when g.schedule in ('monthly', 'yearly') then public.period_start(g.schedule, p_day) else p_day end into s
    from public.groups g where g.id = owing[1];
  select string_agg(x.owed || ' ' || x.metric, ' and ' order by x.n) into words
    from (select q.n, q.v->>'metric' as metric,
                 trim_scale(public.quota_target(q.v) - public.done_between(owing[1], p_user, q.v->>'metric', s, p_day)) as owed
            from public.groups g cross join lateral jsonb_array_elements(g.quotas) with ordinality q(v, n) where g.id = owing[1]) x
   where x.owed > 0;
  if cardinality(owing) > 1 then words := words || ' and ' || (cardinality(owing) - 1) || ' more'; end if;
  select array_agg(coalesce(nullif(p.display_name, ''), p.username) order by gm.user_id) into who
    from public.groups g join public.group_members gm on gm.group_id = g.id join public.profiles p on p.id = gm.user_id
   where g.id = owing[1] and gm.user_id <> p_user and not public.blocked_between(p_user, gm.user_id)
     and not exists (select 1 from jsonb_array_elements(g.quotas) q
                      where public.done_between(g.id, gm.user_id, q->>'metric', s, p_day) < public.quota_target(q));
  return jsonb_build_object('streak', public.day_streak(p_user, p_day), 'unit', 'day', 'left', coalesce(left(words, 120), ''),
    'crew', case cardinality(who) when 1 then who[1] || ' is done' when 2 then who[1] || ' and ' || who[2] || ' are done'
                 else coalesce(left(array_to_string(who[1:cardinality(who) - 1], ', ') || ' and ' || who[cardinality(who)] || ' are done', 120), '') end);
end $$;

-- The phones it is time to start a card on, claimed as they are handed out: 22:15 to 23:55
-- where each is, so a run that was missed is made up and nobody gets a card with nothing left.
create or replace function public.countdown_starts_due(at timestamptz default now())
returns table (phone text, token text, state jsonb, deadline timestamptz, day date)
language plpgsql security definer set search_path = public as $$
declare r record; says jsonb;
begin
  for r in
    select s.phone as ph, s.user_id as uid, (at at time zone s.tz)::date as d, s.tz as z
      from public.live_activity_starts s join public.profiles p on p.id = s.user_id and p.suspended_at is null
     where (at at time zone s.tz)::time >= '22:15' and (at at time zone s.tz)::time < '23:55'
       and s.started_day is distinct from (at at time zone s.tz)::date
     for update of s skip locked
  loop
    says := public.countdown_says(r.uid, r.d);
    continue when says is null;
    return query
      update public.live_activity_starts s set started_day = r.d, state = says
       where s.phone = r.ph
      returning s.phone, s.token, says, (r.d + 1)::timestamp at time zone r.z, r.d;
  end loop;
end $$;

-- The same question as the cron job asks before it calls anything.
create or replace function public.countdown_waiting(at timestamptz default now()) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.live_activity_tokens)
      or exists (select 1 from public.live_activity_starts s
                  where (at at time zone s.tz)::time >= '22:15' and (at at time zone s.tz)::time < '23:55'
                    and s.started_day is distinct from (at at time zone s.tz)::date);
$$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('save_countdown_start', 'drop_countdown_start', 'countdown_card', 'countdown_start_token', 'live_activity_mark',
                              'goal_due_today', 'countdown_says', 'countdown_starts_due', 'countdown_waiting') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
    if f.proname in ('save_countdown_start', 'drop_countdown_start') then execute format('grant execute on function %s to authenticated', f.sig); end if;
    if f.proname in ('countdown_card', 'countdown_start_token') then execute format('grant execute on function %s to anon, authenticated', f.sig); end if;
  end loop;
end $$;

select cron.unschedule('live-activity-stages') where exists (select 1 from cron.job where jobname = 'live-activity-stages');
select cron.schedule('live-activity-stages', '* * * * *', $cron$
  select net.http_post(
    url     := 'https://txvjakpeyfnzigtsvmja.supabase.co/functions/v1/liveactivity',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-hook-secret', (select value from private.config where key = 'hook_secret')),
    body    := '{}'::jsonb
  ) where exists (select 1 from private.config where key = 'hook_secret' and value <> '')
      and public.countdown_waiting();
$cron$);
