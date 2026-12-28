-- What row level security is supposed to stop, from a normal user's seat.
--
-- These policies had no tests at all until now: test/schema.test.sh was applying the
-- tables without the "enable row level security" statements, so every one of them was
-- being exercised against a database where RLS was simply switched off. Anything below
-- would have passed no matter what the policies said.
--
-- Run through test/schema.test.sh, which builds the database first.
\set ON_ERROR_STOP on

insert into auth.users values
  ('aaaaaaaa-0000-0000-0000-000000000001'),   -- in the group
  ('aaaaaaaa-0000-0000-0000-000000000002'),   -- in the group
  ('aaaaaaaa-0000-0000-0000-000000000003');   -- not in it
insert into public.profiles (id, username) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'polari'),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'polsam'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'polnosy');
insert into public.groups (id, name, quotas) overriding system value
  values (90, 'Mornings', '[{"metric":"pushups","target":50}]');
insert into public.group_members values
  (90, 'aaaaaaaa-0000-0000-0000-000000000001'),
  (90, 'aaaaaaaa-0000-0000-0000-000000000002');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value
  values (900, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 50, 'ari.mp4', current_date);
insert into public.comments (id, post_id, user_id, body) overriding system value
  values (900, 900, 'aaaaaaaa-0000-0000-0000-000000000001', 'nice');
select setval(pg_get_serial_sequence('public.groups', 'id'), 1);
select setval(pg_get_serial_sequence('public.posts', 'id'), 1);
select setval(pg_get_serial_sequence('public.comments', 'id'), 1);

-- ---- what the anon key can reach (v31, v32)
--
-- Checked here, before the blanket grant below hands app2 everything: this is about the
-- grant a function is created with, not about what a test role was given afterwards.
--
-- `revoke ... from public` alone does not do this on Supabase, and a plain Postgres cannot
-- show you that: Supabase grants EXECUTE on functions in `public` to anon and authenticated
-- *directly*, and revoking from PUBLIC leaves a direct grant standing. So every revoke here
-- names the roles, and these checks passed for a while against a database where two of them
-- were not true. Name the roles.
--
-- Both due_now functions claim what they return, so calling one is not a read — it spends
-- the reminder. PostgREST serves everything in `public` to whoever holds the anon key, and
-- that key ships inside index.html on purpose, so a function left on its default grant was
-- one POST away from anybody who viewed source. Repeated calls would have claimed every
-- pending reminder and sent none, with nothing anywhere saying why.
do $$
begin
  if has_function_privilege('anon', 'public.wheel_due_now()', 'EXECUTE') then
    raise exception 'anyone with the anon key could spend everybody''s spin-day reminders';
  end if;
  -- v34 replaced day_due_now() with one decision per person per day. The rule is the same
  -- and it matters more: this one claims all three kinds, so a caller who could spend them
  -- could silence somebody's whole day.
  if has_function_privilege('anon', 'public.notices_due_now(timestamptz)', 'EXECUTE') then
    raise exception 'anyone with the anon key could spend everybody''s notifications';
  end if;
  if has_function_privilege('authenticated', 'public.notices_due_now(timestamptz)', 'EXECUTE') then
    raise exception 'any signed-in account could spend everybody''s notifications';
  end if;
  -- And the one caller that does need it still has it.
  if not has_function_privilege('service_role', 'public.notices_due_now(timestamptz)', 'EXECUTE') then
    raise exception 'the cron cannot call notices_due_now, so no reminder would ever go out';
  end if;
  -- The window onto cron.job_run_details is the cron's own. It reports what is broken
  -- about the project, which is nobody else's business.
  if has_function_privilege('anon', 'public.cron_health(int)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.cron_health(int)', 'EXECUTE') then
    raise exception 'the app can read which scheduled jobs are failing';
  end if;
  if not has_function_privilege('service_role', 'public.cron_health(int)', 'EXECUTE') then
    raise exception 'the cron cannot read its own health, so a failure stays silent';
  end if;
  -- How far into a challenge somebody is, is theirs and their group's, not the world's.
  if has_function_privilege('anon', 'public.challenge_day_count(bigint, date)', 'EXECUTE')
     or has_function_privilege('anon', 'public.challenge_required(bigint)', 'EXECUTE') then
    raise exception 'a signed-out caller could read challenge progress';
  end if;
  -- The hour a prompt lands is not anybody's to look up for somebody else.
  if has_function_privilege('anon', 'public.slot_hour(uuid, date)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.slot_hour(uuid, date)', 'EXECUTE') then
    raise exception 'the notification hour is readable by the app';
  end if;
  -- And the one v34 replaced is gone rather than left claiming rows under a default kind.
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname = 'day_due_now') then
    raise exception 'day_due_now is still here and would double-send against notices_due_now';
  end if;
  -- v33's invite link. code_group is deliberately open to anon: whoever follows a link has
  -- no account yet, and it answers with a name and nothing else. The other two are not.
  if not has_function_privilege('anon', 'public.code_group(text)', 'EXECUTE') then
    raise exception 'somebody following an invite link cannot be told which group it is for';
  end if;
  if has_function_privilege('anon', 'public.join_by_code(text)', 'EXECUTE') then
    raise exception 'a signed-out caller could add themselves to a group';
  end if;
  if has_function_privilege('anon', 'public.group_code(bigint, boolean)', 'EXECUTE') then
    raise exception 'a signed-out caller could mint an invite link for any group';
  end if;
  if not has_function_privilege('authenticated', 'public.join_by_code(text)', 'EXECUTE') then
    raise exception 'a signed-in account cannot take an invite link';
  end if;
  -- Muting is set through a function, not an update policy: a policy letting you write
  -- your own membership row would also let you rewrite its group_id, which is joining any
  -- group you can name. So there must be no update policy on that table at all.
  if exists (select 1 from pg_policies
              where schemaname = 'public' and tablename = 'group_members' and cmd = 'UPDATE') then
    raise exception 'group_members has an update policy, which is a way into any group';
  end if;
  if has_function_privilege('anon', 'public.mute_group(bigint, boolean)', 'EXECUTE') then
    raise exception 'a signed-out caller could mute somebody';
  end if;
  if not has_function_privilege('authenticated', 'public.mute_group(bigint, boolean)', 'EXECUTE') then
    raise exception 'a member cannot mute their own group';
  end if;
  -- v40's per-person links. The table holds codes that make friendships, so nothing reads it
  -- directly: RLS on, no policies, and the functions are the only way in.
  if not (select relrowsecurity from pg_class where oid = 'public.invite_links'::regclass) then
    raise exception 'invite_links is readable without row level security';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'invite_links') then
    raise exception 'invite_links has a policy, so somebody can read other people''s codes';
  end if;
  if has_function_privilege('anon', 'public.my_invite_code(bigint, boolean)', 'EXECUTE') then
    raise exception 'a signed-out caller could mint an invite in somebody''s name';
  end if;
  if not has_function_privilege('authenticated', 'public.my_invite_code(bigint, boolean)', 'EXECUTE') then
    raise exception 'a member cannot get their own invite link';
  end if;
  -- Closing a flag is the other way round: the app calls it on every load, and applying a
  -- rule that is already true costs nothing and claims nothing.
  if not has_function_privilege('authenticated', 'public.close_due_flags()', 'EXECUTE') then
    raise exception 'the app cannot close a flag whose time is up';
  end if;
  if has_function_privilege('anon', 'public.close_due_flags()', 'EXECUTE') then
    raise exception 'a signed-out caller could close flags';
  end if;
end $$;

-- ---- profiles (v49)
-- The anon key is in the app and on the website, so whatever anon can read, anybody can.
-- A profile is for signed-in people, and of it only the public side: a birthday, a gender
-- and a time zone are the owner's alone, fetched through my_profile().
do $$
begin
  if has_table_privilege('anon', 'public.profiles', 'SELECT')
     or has_column_privilege('anon', 'public.profiles', 'username', 'SELECT') then
    raise exception 'anyone with the anon key could read profiles';
  end if;
  if has_column_privilege('authenticated', 'public.profiles', 'birthday', 'SELECT')
     or has_column_privilege('authenticated', 'public.profiles', 'gender', 'SELECT')
     or has_column_privilege('authenticated', 'public.profiles', 'tz', 'SELECT') then
    raise exception 'any signed-in account could read everybody''s birthday, gender or time zone';
  end if;
  if not has_column_privilege('authenticated', 'public.profiles', 'username', 'SELECT')
     or not has_column_privilege('authenticated', 'public.profiles', 'avatar_path', 'SELECT') then
    raise exception 'signed-in accounts can no longer see who anybody is';
  end if;
  if has_function_privilege('anon', 'public.my_profile()', 'EXECUTE') then
    raise exception 'my_profile() is open to the anon key';
  end if;
  -- The Apple refresh tokens (v68) are the service role's alone.
  if has_table_privilege('authenticated', 'public.apple_tokens', 'SELECT')
     or has_table_privilege('anon', 'public.apple_tokens', 'SELECT')
     or has_table_privilege('authenticated', 'public.apple_tokens', 'INSERT') then
    raise exception 'apple_tokens is reachable from the API';
  end if;
  -- Every table in public has RLS on. A new one without it is open to the anon key.
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity) then
    raise exception 'a table in public has row level security off: %', (select string_agg(c.relname, ', ')
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity);
  end if;
end $$;

-- As a signed-in account: somebody else's public side reads, their birthday does not, and
-- your own birthday comes back through my_profile().
update public.profiles set birthday = '2000-01-02', tz = 'America/Chicago' where username in ('polari', 'polsam');
set role authenticated;
select set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000001', false);
do $$
declare n int; b date;
begin
  select count(*) into n from public.profiles where username = 'polsam';
  if n <> 1 then raise exception 'a signed-in account cannot see somebody else''s username'; end if;
  begin
    perform birthday from public.profiles where username = 'polsam';
    raise exception 'a signed-in account read somebody else''s birthday';
  exception when insufficient_privilege then null;
  end;
  select (public.my_profile()).birthday into b;
  if b is distinct from '2000-01-02' then raise exception 'my_profile() did not return your own birthday: %', b; end if;
end $$;
reset role;
set role anon;
select set_config('test.uid', '', false);
do $$
begin
  begin
    perform 1 from public.profiles limit 1;
    raise exception 'the anon key read profiles';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- ---- v65: who can call what, length limits, and how fast one person can write
--
-- Checked here, before app2 is handed everything below.
do $$
declare open_to_anon text[];
begin
  select array_agg(p.oid::regprocedure::text order by 1) into open_to_anon
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE');
  -- The last two are a phone's own (v77): iOS wakes the app with nobody signed in when the
  -- server starts its countdown card, and all it can do with them is hand a token back, with
  -- the key that phone was given. Without the right key they do nothing (checked just below).
  if cardinality(open_to_anon) <> 4 or not open_to_anon @> array['code_group(text)', 'quota_numbers(timestamp with time zone)',
      'countdown_card(uuid,text,text,double precision)', 'countdown_start_token(uuid,text)'] then
    raise exception 'the anon key can call more (or less) than the four signed-out functions: %', open_to_anon;
  end if;
  set local role anon;
  if public.countdown_card(gen_random_uuid(), 'card-anon', repeat('b', 64), extract(epoch from now()))
     or public.countdown_start_token(gen_random_uuid(), repeat('b', 64)) then
    raise exception 'the countdown functions did something for a signed-out caller without a key';
  end if;
  reset role;
  if exists (select 1 from public.live_activity_tokens where activity_id = 'card-anon')
     or exists (select 1 from public.live_activity_starts where token = repeat('b', 64)) then
    raise exception 'a signed-out caller without a key left something behind';
  end if;
  if has_function_privilege('authenticated', 'public.unspun(bigint, uuid, date)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.rate_ok(text, int, interval, int, interval)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.media_held(text[])', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.write_limit()', 'EXECUTE') then
    raise exception 'a signed-in account can call a function the app never calls';
  end if;
  if not has_function_privilege('authenticated', 'public.is_member(bigint)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.are_friends(uuid, uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.my_profile()', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.moderating()', 'EXECUTE') then
    raise exception 'a signed-in account lost a function the app or its policies call';
  end if;
  if not has_function_privilege('service_role', 'public.rate_ok(text, int, interval, int, interval)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.media_held(text[])', 'EXECUTE') then
    raise exception 'the edge functions cannot reach what they call';
  end if;
end $$;

-- Everything below writes and then rolls itself back (the QT001 at the end), so the tests
-- after it start from the same rows as before.
do $$
declare got text; ok boolean;
begin
  begin
    -- A function made from now on is closed to anon from the start.
    create function public.v65_probe() returns int language sql as 'select 1';
    if has_function_privilege('anon', 'public.v65_probe()', 'EXECUTE') then
      raise exception 'a new function starts out open to the anon key';
    end if;

    -- Length limits.
    begin
      insert into public.posts (group_id, user_id, metric, amount, video_path, day, caption)
        values (90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 1, 'cap.mp4', current_date, repeat('x', 201));
      raise exception 'a 201-character caption went in';
    exception when check_violation then null;
    end;
    insert into public.posts (group_id, user_id, metric, amount, video_path, day, caption)
      values (90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 1, 'cap.mp4', current_date, repeat('x', 200));
    begin
      insert into public.posts (group_id, user_id, metric, amount, video_path, day)
        values (90, 'aaaaaaaa-0000-0000-0000-000000000001', repeat('m', 41), 1, 'met.mp4', current_date);
      raise exception 'a 41-character metric went in';
    exception when check_violation then null;
    end;
    begin
      insert into public.groups (name, quotas) values (repeat('n', 41), '[{"metric":"pushups","target":1}]');
      raise exception 'a 41-character group name went in';
    exception when check_violation then null;
    end;
    begin
      insert into public.groups (name, goal, quotas) values ('ok', repeat('g', 201), '[{"metric":"pushups","target":1}]');
      raise exception 'a 201-character goal went in';
    exception when check_violation then null;
    end;

    -- How fast: 30 posts in an hour are fine, the 31st is not. Written with nobody signed in
    -- first, which is not counted against anybody, then once as them.
    perform set_config('test.uid', '', true);
    insert into public.posts (group_id, user_id, metric, amount, video_path, day)
      select 90, 'aaaaaaaa-0000-0000-0000-000000000002', 'pushups', 1, 'burst' || i || '.mp4', current_date
        from generate_series(1, 30) i;
    perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
    begin
      insert into public.posts (group_id, user_id, metric, amount, video_path, day)
        values (90, 'aaaaaaaa-0000-0000-0000-000000000002', 'pushups', 1, 'one-more.mp4', current_date);
      raise exception 'the 31st post in an hour went in';
    exception when raise_exception then
      get stacked diagnostics got = message_text;
      if got not like 'That''s a lot in a short time%' then raise; end if;
    end;
    -- Somebody else is not held back by it.
    insert into public.posts (group_id, user_id, metric, amount, video_path, day)
      values (90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 1, 'mine.mp4', current_date);
    -- And the same rule stands on the other tables.
    perform set_config('test.uid', '', true);
    insert into public.comments (post_id, user_id, body)
      select 900, 'aaaaaaaa-0000-0000-0000-000000000002', 'c' || i from generate_series(1, 60) i;
    perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
    begin
      insert into public.comments (post_id, user_id, body) values (900, 'aaaaaaaa-0000-0000-0000-000000000002', 'again');
      raise exception 'the 61st comment in an hour went in';
    exception when raise_exception then
      get stacked diagnostics got = message_text;
      if got not like 'That''s a lot in a short time%' then raise; end if;
    end;
    if (select count(*) from pg_trigger where tgname in ('messages_write_limit', 'invites_write_limit', 'groups_write_limit')) <> 3 then
      raise exception 'messages, invites or groups have no write limit';
    end if;
    perform set_config('test.uid', '', true);

    -- rate_ok(): yes until a limit, then no, and a no is not counted.
    if not public.rate_ok('t1', 2, '1 hour', 3, '1 day') or not public.rate_ok('t1', 2, '1 hour', 3, '1 day')
       or public.rate_ok('t1', 2, '1 hour', 3, '1 day') then
      raise exception 'rate_ok() did not stop at its hourly limit';
    end if;
    if not public.rate_ok('t2', 2, '1 hour', 3, '1 day') then raise exception 'rate_ok() keys are not apart'; end if;
    if exists (select 1 from public.rate_hits where key in ('t1', 't2')) then
      raise exception 'rate_ok() kept a key as it was typed';
    end if;

    -- media_held(): what a report points at, and a file whose post is hidden, are held; a
    -- post's file with nothing against it is not.
    insert into public.reports (by_user, user_id, what, thing_id, reason, media_path)
      values ('aaaaaaaa-0000-0000-0000-000000000002', 'aaaaaaaa-0000-0000-0000-000000000003', 'user', null, 'spam', '90/x/1.mp4');
    insert into public.posts (id, group_id, user_id, metric, amount, video_path, day, hidden_at) overriding system value
      values (950, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 1, '90/a/hidden.mp4', current_date, now());
    select coalesce(array_agg(x order by x), '{}') into got
      from public.media_held(array['90/x/1.mp4.jpg', '90/a/hidden.mp4', 'ari.mp4', '90/x/other.mp4']) x;
    if got <> '{90/a/hidden.mp4,90/x/1.mp4}' then
      raise exception 'media_held() held the wrong files: %', got;
    end if;

    raise exception using errcode = 'QT001';
  exception when sqlstate 'QT001' then null;
  end;
end $$;

-- ---- v66: the counter split in two, and a fixed search_path where there was none
do $$
declare n int;
begin
  if has_function_privilege('anon', 'public.rate_count(text, interval)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.rate_count(text, interval)', 'EXECUTE')
     or has_function_privilege('anon', 'public.rate_add(text[])', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.rate_add(text[])', 'EXECUTE') then
    raise exception 'the sign-in counters can be reached from the app';
  end if;
  if not has_function_privilege('service_role', 'public.rate_count(text, interval)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.rate_add(text[])', 'EXECUTE') then
    raise exception 'the sign-in function cannot reach its counters';
  end if;
  begin
    if public.rate_count('v66-a', '10 minutes') <> 0 then raise exception 'a new key started above nought'; end if;
    perform public.rate_add(array['v66-a', 'v66-b']);
    perform public.rate_add(array['v66-a']);
    if public.rate_count('v66-a', '10 minutes') <> 2 or public.rate_count('v66-b', '10 minutes') <> 1 then
      raise exception 'rate_add() and rate_count() disagree: % and %', public.rate_count('v66-a', '10 minutes'), public.rate_count('v66-b', '10 minutes');
    end if;
    if public.rate_count('v66-c', '10 minutes') <> 0 then raise exception 'keys are not kept apart'; end if;
    if exists (select 1 from public.rate_hits where key like 'v66-%') then raise exception 'a key was kept as it was typed'; end if;
    -- The window is the window: an old failure is not counted against a short one.
    update public.rate_hits set at = now() - interval '1 hour' where key = encode(sha256(convert_to('v66-b', 'UTF8')), 'hex');
    if public.rate_count('v66-b', '10 minutes') <> 0 or public.rate_count('v66-b', '1 day') <> 1 then
      raise exception 'rate_count() did not keep to its window';
    end if;
    raise exception using errcode = 'QT001';
  exception when sqlstate 'QT001' then null;
  end;
  select count(*) into n from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname in ('wheel_cycle', 'consents_append_only', 'chat_reads_stamp', 'borrow_slice')
     and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%');
  if n > 0 then raise exception '% of the four still has no fixed search_path', n; end if;
end $$;

create role app2 nologin;
-- A signed-in account, as far as policies written `to authenticated` are concerned.
grant authenticated to app2;
grant usage on schema public, auth to app2;
grant select, insert, update, delete on all tables in schema public to app2;
grant usage, select on all sequences in schema public to app2;
grant execute on all functions in schema public, auth to app2;
set role app2;

-- Helper: run a statement and say whether it was refused or silently affected nothing.
-- RLS refuses a write two different ways — an error on insert, zero rows on update and
-- delete — so both have to count as "stopped".
--
-- EXECUTE does not set FOUND, only GET DIAGNOSTICS. Reading FOUND here instead returns
-- whatever some earlier statement left behind, which made every update and delete check
-- below pass without touching the policies at all.
create or replace function pg_temp.blocked(stmt text) returns boolean
language plpgsql as $$
declare n bigint;
begin
  execute stmt;
  get diagnostics n = row_count;
  return n = 0;              -- filtered out by the policy
exception when others then
  return true;               -- refused outright
end $$;

do $$
declare n int;
begin
  ---- somebody outside the group
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000003', true);

  select count(*) into n from public.posts;
  if n <> 0 then raise exception 'an outsider can read % posts', n; end if;

  select count(*) into n from public.comments;
  if n <> 0 then raise exception 'an outsider can read % comments', n; end if;

  select count(*) into n from public.group_members;
  if n <> 0 then raise exception 'an outsider can read the member list'; end if;

  if not pg_temp.blocked($q$insert into public.posts (group_id, user_id, metric, amount, video_path, day)
      values (90, 'aaaaaaaa-0000-0000-0000-000000000003', 'pushups', 50, 'x.mp4', current_date)$q$) then
    raise exception 'an outsider posted to a group they are not in';
  end if;

  if not pg_temp.blocked($q$insert into public.comments (post_id, user_id, body)
      values (900, 'aaaaaaaa-0000-0000-0000-000000000003', 'hello')$q$) then
    raise exception 'an outsider commented on a group they are not in';
  end if;

  -- Usernames are deliberately public: that is how you find someone to add.
  select count(*) into n from public.profiles;
  if n < 3 then raise exception 'usernames should be public, saw %', n; end if;

  ---- somebody inside the group, but not the author
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);

  select count(*) into n from public.posts;
  if n <> 1 then raise exception 'a member should see the group''s posts, saw %', n; end if;

  if not pg_temp.blocked($q$delete from public.posts where id = 900$q$) then
    raise exception 'a member deleted somebody else''s post';
  end if;

  if not pg_temp.blocked($q$delete from public.comments where id = 900$q$) then
    raise exception 'a member deleted somebody else''s comment';
  end if;

  if not pg_temp.blocked($q$update public.profiles set display_name = 'Nicked' where username = 'polari'$q$) then
    raise exception 'somebody edited another person''s profile';
  end if;

  -- Posting as someone else, from inside the group, is still forbidden.
  if not pg_temp.blocked($q$insert into public.posts (group_id, user_id, metric, amount, video_path, day)
      values (90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 50, 'forged.mp4', current_date)$q$) then
    raise exception 'a member posted under somebody else''s name';
  end if;

  -- Nor is sending an invite in someone else's name.
  if not pg_temp.blocked($q$insert into public.invites (type, from_user, to_user)
      values ('friend', 'aaaaaaaa-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000003')$q$) then
    raise exception 'an invite was sent in somebody else''s name';
  end if;

  ---- the author
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000001', true);

  update public.profiles set display_name = 'Ari' where id = auth.uid();
  if (select display_name from public.profiles where id = auth.uid()) <> 'Ari' then
    raise exception 'nobody could edit their own profile';
  end if;

  delete from public.comments where id = 900;
  if exists (select 1 from public.comments where id = 900) then raise exception 'the author could not delete their own comment'; end if;

  delete from public.posts where id = 900;
  if exists (select 1 from public.posts where id = 900) then raise exception 'the author could not delete their own post'; end if;
end $$;

reset role;
\echo 'PASS: base policies'

-- v14: a like is governed by the post it is on.
-- Seeded as the owner: the fixtures are not what is under test. Someone outside the group can neither
-- see one nor leave one, and nobody can like as somebody else.
do $$
declare gid bigint; pid bigint;
begin
  insert into auth.users (id) values
    ('00000000-0000-0000-0000-0000000000e1'), ('00000000-0000-0000-0000-0000000000e2')
    on conflict do nothing;
  insert into public.profiles (id, username) values
    ('00000000-0000-0000-0000-0000000000e1', 'liker'), ('00000000-0000-0000-0000-0000000000e2', 'notinvited')
    on conflict do nothing;

  perform set_config('test.uid', '00000000-0000-0000-0000-0000000000e1', true);
  insert into public.groups (name, quotas, created_by)
    values ('likes', '[{"metric":"pushups","target":10}]', '00000000-0000-0000-0000-0000000000e1') returning id into gid;
  insert into public.group_members (group_id, user_id) values (gid, '00000000-0000-0000-0000-0000000000e1');
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (gid, '00000000-0000-0000-0000-0000000000e1', 'pushups', 10, 'x.mp4', current_date) returning id into pid;
  -- From here on as app2, or the owner bypasses every policy below.
  set local role app2;

  -- A member may like it, once, and liking again is the same as having liked it.
  insert into public.likes (post_id, user_id) values (pid, '00000000-0000-0000-0000-0000000000e1');
  begin
    insert into public.likes (post_id, user_id) values (pid, '00000000-0000-0000-0000-0000000000e1');
    raise exception 'the same person liked the same post twice';
  exception when unique_violation then null; end;

  -- Not as somebody else, even from inside the group.
  if pg_temp.blocked(format($q$insert into public.likes (post_id, user_id) values (%s, '00000000-0000-0000-0000-0000000000e2')$q$, pid)) is false then
    raise exception 'a member liked a post as another person';
  end if;

  -- And not at all from outside it.
  perform set_config('test.uid', '00000000-0000-0000-0000-0000000000e2', true);
  if pg_temp.blocked(format($q$insert into public.likes (post_id, user_id) values (%s, '00000000-0000-0000-0000-0000000000e2')$q$, pid)) is false then
    raise exception 'somebody outside the group liked a post in it';
  end if;
  if exists (select 1 from public.likes where post_id = pid) then
    raise exception 'somebody outside the group can see who liked a post in it';
  end if;

  -- The person who left it can take it back; nobody else can.
  if pg_temp.blocked(format($q$delete from public.likes where post_id = %s$q$, pid)) is false then
    raise exception 'somebody else removed a like that was not theirs';
  end if;
  perform set_config('test.uid', '00000000-0000-0000-0000-0000000000e1', true);
  delete from public.likes where post_id = pid and user_id = '00000000-0000-0000-0000-0000000000e1';
  if exists (select 1 from public.likes where post_id = pid) then
    raise exception 'taking back your own like did nothing';
  end if;
end $$;

\echo 'PASS: like policies'


-- ---- questioning somebody's proof (v27)
--
-- Almost all of this feature is a rule about who may do what and when, so almost all of it
-- is policy. A line dropped here fails nowhere else: it lets somebody flag their own post,
-- or vote on the flag against it, or move the clock until they like the answer, and nothing
-- on screen would say a thing.
--
-- The group is four: the author and three who may vote on them.
reset role;
insert into auth.users values
  ('aaaaaaaa-0000-0000-0000-000000000004'),
  ('aaaaaaaa-0000-0000-0000-000000000005');
insert into public.profiles (id, username) values
  ('aaaaaaaa-0000-0000-0000-000000000004', 'polkit'),
  ('aaaaaaaa-0000-0000-0000-000000000005', 'polrose');
-- The author's own clock is what a flag closes against, so it is deliberately nowhere near
-- whatever this database is set to.
update public.profiles set tz = 'Pacific/Auckland' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
insert into public.group_members values
  (90, 'aaaaaaaa-0000-0000-0000-000000000004'),
  (90, 'aaaaaaaa-0000-0000-0000-000000000005');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value
  values (901, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 20, 'ari2.mp4', current_date),
         (903, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 30, 'ari4.mp4', current_date),
         (904, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 30, 'ari5.mp4', current_date),
         (905, 90, 'aaaaaaaa-0000-0000-0000-000000000001', 'pushups', 30, 'ari6.mp4', current_date);
set role app2;

-- Who may raise one, and who decides when it ends.
do $$
declare n int; fid bigint; shuts timestamptz; zone text; raiser uuid;
begin
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000003', true);
  if not pg_temp.blocked($q$insert into public.flags (post_id, by_user, reason)
      values (901, 'aaaaaaaa-0000-0000-0000-000000000003', 'nope')$q$) then
    raise exception 'an outsider flagged a post in a group they are not in';
  end if;
  select count(*) into n from public.flags;
  if n <> 0 then raise exception 'an outsider can read % flags', n; end if;

  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000001', true);
  if not pg_temp.blocked($q$insert into public.flags (post_id, by_user, reason)
      values (901, 'aaaaaaaa-0000-0000-0000-000000000001', 'flagging myself')$q$) then
    raise exception 'somebody flagged their own post';
  end if;

  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
  -- Two things are sent deliberately wrong here, and neither is supposed to survive.
  --
  -- by_user names somebody else. That does not get refused, it gets overwritten: the guard
  -- puts auth.uid() there before the policy is even looked at. Refusing would be fine too —
  -- what must never happen is a row carrying the name of somebody who did not raise it.
  --
  -- closes_at is 400 days out. The database is supposed to throw it away and work out its
  -- own, or the clock is one the browser can move.
  insert into public.flags (post_id, by_user, reason, closes_at)
    values (901, 'aaaaaaaa-0000-0000-0000-000000000001', 'elbows barely bent', now() + interval '400 days')
    returning id, closes_at, by_user into fid, shuts, raiser;
  if raiser <> 'aaaaaaaa-0000-0000-0000-000000000002' then
    raise exception 'a flag was stored against somebody who did not raise it: %', raiser;
  end if;
  if shuts > now() + interval '2 days' then
    raise exception 'the browser set when the flag closes: %', shuts;
  end if;
  if shuts <= now() then raise exception 'a flag opened already closed'; end if;
  -- Three hours before the flagged person's own midnight, wherever in the world they are.
  -- Unless that hour has already gone, in which case half an hour, which is the other arm.
  select coalesce(nullif(tz, ''), 'UTC') into zone from public.profiles
    where id = 'aaaaaaaa-0000-0000-0000-000000000001';
  if (shuts at time zone zone)::time <> time '21:00'
     and shuts > now() + interval '31 minutes' then
    raise exception 'a flag with time on the clock closes at % local, not 21:00',
      (shuts at time zone zone)::time;
  end if;

  -- Raising one is a vote, or "everybody has voted" could never be reached in a pair. And
  -- it is a vote by whoever really raised it, not by the name that was sent.
  select count(*) into n from public.flag_votes where flag_id = fid and agree
    and user_id = 'aaaaaaaa-0000-0000-0000-000000000002';
  if n <> 1 then raise exception 'raising a flag did not count as agreeing with it, saw %', n; end if;

  -- One per post, ever: a post the group already stood behind is not asked about twice.
  if not pg_temp.blocked($q$insert into public.flags (post_id, by_user, reason)
      values (901, 'aaaaaaaa-0000-0000-0000-000000000002', 'again')$q$) then
    raise exception 'the same post was flagged twice';
  end if;

  -- Nobody writes an outcome or a deadline by hand: flags has no update policy at all.
  if not pg_temp.blocked(format($q$update public.flags set outcome = 'dismissed' where id = %s$q$, fid)) then
    raise exception 'somebody decided a flag by writing the answer straight in';
  end if;
  if not pg_temp.blocked(format($q$update public.flags set closes_at = now() - interval '1 hour' where id = %s$q$, fid)) then
    raise exception 'somebody moved the clock on a flag';
  end if;

  -- The person being flagged gets no vote, but does get to see it and read what was said.
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000001', true);
  if not pg_temp.blocked(format($q$insert into public.flag_votes (flag_id, user_id, agree)
      values (%s, 'aaaaaaaa-0000-0000-0000-000000000001', false)$q$, fid)) then
    raise exception 'the flagged person voted on their own flag';
  end if;
  select count(*) into n from public.flags where id = fid;
  if n <> 1 then raise exception 'the flagged person cannot see the flag against them'; end if;

  -- Voting in somebody else's name is not a thing either.
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000004', true);
  if not pg_temp.blocked(format($q$insert into public.flag_votes (flag_id, user_id, agree)
      values (%s, 'aaaaaaaa-0000-0000-0000-000000000002', false)$q$, fid)) then
    raise exception 'somebody voted in another person''s name';
  end if;

  -- One vote each is the primary key's job; changing it before the result is out is not a
  -- second vote, and a mis-tap nobody can undo is not a decision anyone wants to live with.
  insert into public.flag_votes (flag_id, user_id, agree) values (fid, auth.uid(), false);
  update public.flag_votes set agree = true where flag_id = fid and user_id = auth.uid();
  if not (select agree from public.flag_votes where flag_id = fid and user_id = auth.uid()) then
    raise exception 'nobody could change their mind before it closed';
  end if;

  -- Three eligible, three voted, two of them agreeing: it ends early and it is upheld.
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000005', true);
  insert into public.flag_votes (flag_id, user_id, agree) values (fid, auth.uid(), false);
  perform public.close_due_flags();
  if (select outcome from public.flags where id = fid) <> 'upheld' then
    raise exception 'everybody voting did not end it, or 2 against 1 did not uphold it: %',
      (select coalesce(outcome, 'still open') from public.flags where id = fid);
  end if;
  if (select closed_at from public.flags where id = fid) is null then
    raise exception 'a closed flag carries no closing time';
  end if;

  -- And once it is decided, it is decided.
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000004', true);
  if not pg_temp.blocked(format($q$update public.flag_votes set agree = false
      where flag_id = %s and user_id = auth.uid()$q$, fid)) then
    raise exception 'somebody changed their vote after the result was out';
  end if;
end $$;

-- More against than for: the post stands.
do $$
declare fid bigint;
begin
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
  insert into public.flags (post_id, by_user, reason) values (905, auth.uid(), 'looks short') returning id into fid;
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000004', true);
  insert into public.flag_votes (flag_id, user_id, agree) values (fid, auth.uid(), false);
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000005', true);
  insert into public.flag_votes (flag_id, user_id, agree) values (fid, auth.uid(), false);
  perform public.close_due_flags();
  if (select outcome from public.flags where id = fid) <> 'dismissed' then
    raise exception 'one for and two against should leave the post standing, got %',
      (select coalesce(outcome, 'still open') from public.flags where id = fid);
  end if;
end $$;

-- An open one, still waiting on people, with time left on the clock, is left alone.
do $$
declare fid bigint;
begin
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
  insert into public.flags (post_id, by_user, reason) values (904, auth.uid(), 'still thinking') returning id into fid;
  perform public.close_due_flags();
  if (select outcome from public.flags where id = fid) is not null then
    raise exception 'a flag still open and still waiting on people was closed early';
  end if;
end $$;

-- An even split is the case the rule is really about: a push, and the post stands. One of
-- the three never voted, so it is the clock that ends this one rather than a full house —
-- and the clock is wound back from outside, because no policy lets anybody move it.
do $$
begin
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
  insert into public.flags (post_id, by_user, reason) values (903, auth.uid(), 'not sure about these');
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000004', true);
  insert into public.flag_votes (flag_id, user_id, agree)
    values ((select id from public.flags where post_id = 903), auth.uid(), false);
end $$;

reset role;
update public.flags set closes_at = now() - interval '1 minute' where post_id = 903;
set role app2;

do $$
begin
  perform set_config('test.uid', 'aaaaaaaa-0000-0000-0000-000000000002', true);
  perform public.close_due_flags();
  if (select outcome from public.flags where post_id = 903) <> 'dismissed' then
    raise exception 'one each way is a push and the post stands, got %',
      (select coalesce(outcome, 'still open') from public.flags where post_id = 903);
  end if;
  if (select closed_at from public.flags where post_id = 903) is null then
    raise exception 'the clock running out did not close it';
  end if;
end $$;
