-- Assertions about schema.sql's v6 block. Every check raises on failure, so the file
-- either runs to the end or stops at the first thing that is wrong.
-- Run it with test/schema.test.sh, which builds a throwaway database first.
\set ON_ERROR_STOP on

insert into auth.users values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222'), ('33333333-3333-3333-3333-333333333333');
insert into public.profiles (id, username) values
  ('11111111-1111-1111-1111-111111111111','ari'), ('22222222-2222-2222-2222-222222222222','sam'), ('33333333-3333-3333-3333-333333333333','outsider');
insert into public.groups (id, name, quotas) overriding system value values (1,'Mornings','[{"metric":"pushups","target":50}]');
insert into public.group_members values (1,'11111111-1111-1111-1111-111111111111'), (1,'22222222-2222-2222-2222-222222222222');

-- A chain of two: what the challenge is, then how many days it runs for. The day wheel is
-- deliberately impossible — 9 days on a 5-day cycle — to prove it gets clamped.
insert into public.wheels (id, group_id, name, every_days, starts_on) overriding system value
  values (1, 1, 'Challenge', 5, current_date - 10);
insert into public.wheel_stages (wheel_id, seq, kind, label, segments) values
  (1, 0, 'challenge', 'Your challenge', '["100 burpees","5k run","plank 3 min","cold shower"]'),
  (1, 1, 'days', 'On how many days', '[9,9,9,9]');

do $$
declare s public.spins; a bigint; b bigint; n int;
begin
  -- cycles are counted from the anchor, so everyone in the group is on the same one
  if public.wheel_cycle((select w from public.wheels w where id = 1), current_date) <> 2 then
    raise exception 'cycle math is wrong';
  end if;

  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  s := public.spin(1, current_date);
  if jsonb_array_length(s.results) <> 2 then raise exception 'both stages should be spun, got %', s.results; end if;
  if s.results->0->>'value' is null then raise exception 'the challenge landed on nothing'; end if;
  -- the animation needs to know which slice, and needs the slices as they were
  if (s.results->0->>'i')::int is null then raise exception 'the spin did not record which slice it landed on'; end if;
  if s.results->0->'segs' <> '["100 burpees","5k run","plank 3 min","cold shower"]'::jsonb then
    raise exception 'the spin did not snapshot the slices, got %', s.results->0->'segs';
  end if;
  if s.results->0->'segs'->((s.results->0->>'i')::int) <> s.results->0->'value' then
    raise exception 'the recorded slice is not the one the value came from';
  end if;
  -- a day wheel can never ask for more days than the cycle has
  if s.days_required <> 5 then raise exception 'days_required should clamp to 5, got %', s.days_required; end if;

  -- Spinning again must return the same row. A dropped connection, a double tap or a
  -- force-quit mid-animation must not become a second roll.
  a := s.id;
  b := (public.spin(1, current_date)).id;
  if a <> b then raise exception 'spinning twice rolled again (% then %)', a, b; end if;
  select count(*) into n from public.spins where wheel_id = 1 and user_id = auth.uid();
  if n <> 1 then raise exception 'expected one spin row, found %', n; end if;

  -- a clock set forward cannot reach a cycle that has not arrived
  if (public.spin(1, current_date + 30)).cycle <> 2 then raise exception 'a wrong clock reached a future cycle'; end if;
end $$;

-- Posting is blocked until you have spun.
do $$
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, '22222222-2222-2222-2222-222222222222', 'pushups', 50, 'x.mp4', current_date);
  raise exception 'a post went through without spinning';
exception when sqlstate 'P0001' then
  if sqlerrm = 'a post went through without spinning' then raise; end if;
  if sqlerrm not like 'Spin %' then raise exception 'wrong refusal: %', sqlerrm; end if;
end $$;

-- ...and goes through once you have.
do $$
declare n int;
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  perform public.spin(1, current_date);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, '22222222-2222-2222-2222-222222222222', 'pushups', 50, 'x.mp4', current_date);
  select count(*) into n from public.unspun(1, '22222222-2222-2222-2222-222222222222', current_date);
  if n <> 0 then raise exception 'still % outstanding after spinning', n; end if;
end $$;

-- Only members, and only once the chain has started.
do $$
begin
  perform set_config('test.uid', '33333333-3333-3333-3333-333333333333', true);
  perform public.spin(1, current_date);
  raise exception 'someone outside the group spun';
exception when others then
  if sqlerrm = 'someone outside the group spun' then raise; end if;
  if sqlerrm not like '%not a member%' then raise exception 'wrong refusal: %', sqlerrm; end if;
end $$;

insert into public.wheels (id, group_id, name, every_days, starts_on) overriding system value
  values (2, 1, 'Future', 7, current_date + 3);
insert into public.wheel_stages (wheel_id, seq, kind, segments) values (2, 0, 'challenge', '["a","b"]');
-- The fixtures above set ids by hand, which leaves the identity sequence behind. Nothing
-- does that in the real app, so catch it up rather than letting it fail the next insert.
select setval(pg_get_serial_sequence('public.wheels', 'id'), (select max(id) from public.wheels));
select setval(pg_get_serial_sequence('public.groups', 'id'), (select max(id) from public.groups));
do $$
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  perform public.spin(2, current_date);
  raise exception 'a wheel was spun before it started';
exception when others then
  if sqlerrm = 'a wheel was spun before it started' then raise; end if;
  if sqlerrm not like '%has not started%' then raise exception 'wrong refusal: %', sqlerrm; end if;
end $$;

-- ---- the same rules from a normal user's seat, where row level security applies
create role app nologin;
-- A signed-in account, as far as policies written `to authenticated` are concerned.
grant authenticated to app;
grant usage on schema public, auth to app;
grant select, insert, update, delete on all tables in schema public to app;
grant usage, select on all sequences in schema public to app;
grant execute on all functions in schema public, auth to app;
set role app;

do $$
declare n int; other bigint;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);

  -- A result you do not like cannot be forged, rewritten, or deleted and rolled again.
  begin
    insert into public.spins (wheel_id, user_id, cycle, results, days_required)
      values (1, auth.uid(), 99, '[{"value":"nothing at all"}]', 0);
    raise exception 'a spin was forged by hand';
  exception when insufficient_privilege or others then
    if sqlerrm = 'a spin was forged by hand' then raise; end if;
  end;

  update public.spins set results = '[{"value":"something easier"}]' where user_id = auth.uid();
  if found then raise exception 'a spin was rewritten'; end if;

  select count(*) into n from public.spins where user_id = auth.uid();
  delete from public.spins where user_id = auth.uid();
  if (select count(*) from public.spins where user_id = auth.uid()) <> n then
    raise exception 'a spin was deleted, so it could be rolled again';
  end if;

  -- Ticking days: your own only.
  insert into public.wheel_days (spin_id, day) select id, current_date from public.spins where user_id = auth.uid() limit 1;
  select id into other from public.spins where user_id <> auth.uid() limit 1;
  begin
    insert into public.wheel_days (spin_id, day) values (other, current_date - 1);
    raise exception 'ticked a day on someone else''s spin';
  exception when others then
    if sqlerrm = 'ticked a day on someone else''s spin' then raise; end if;
  end;

  -- Everyone in the group sees everyone's result. That is the whole point of it.
  select count(*) into n from public.spins;
  if n < 2 then raise exception 'group members should see each other''s spins, saw %', n; end if;

  -- Nobody outside it sees any of it.
  perform set_config('test.uid', '33333333-3333-3333-3333-333333333333', true);
  if (select count(*) from public.spins) <> 0 then raise exception 'an outsider can see spins'; end if;
  if (select count(*) from public.wheels) <> 0 then raise exception 'an outsider can see wheels'; end if;
  if (select count(*) from public.wheel_days) <> 0 then raise exception 'an outsider can see ticks'; end if;
end $$;

reset role;

-- ---- save_wheel: one call, or nothing
do $$
declare wid bigint; n int;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  wid := public.save_wheel(null, 1, 'Extra', 4, current_date, 8, false,
    '[{"kind":"challenge","label":"What","segments":["a","b","c"]},{"kind":"days","label":"How long","segments":["1","2","3"]}]');
  select count(*) into n from public.wheel_stages where wheel_id = wid;
  if n <> 2 then raise exception 'expected 2 stages, got %', n; end if;

  -- editing replaces the slices wholesale
  perform public.save_wheel(wid, 1, 'Extra', 4, current_date, 9, true,
    '[{"kind":"challenge","label":"What","segments":["x","y"]}]');
  select count(*) into n from public.wheel_stages where wheel_id = wid;
  if n <> 1 then raise exception 'stages were not replaced, got %', n; end if;
  if not (select breaks_streak from public.wheels where id = wid) then raise exception 'breaks_streak did not save'; end if;

  -- a day wheel cannot ask for days the cycle does not have
  begin
    perform public.save_wheel(null, 1, 'Bad', 3, current_date, 8, false,
      '[{"kind":"challenge","segments":["a","b"]},{"kind":"days","segments":["1","9"]}]');
    raise exception 'a day wheel asked for more days than the cycle has';
  exception when others then
    if sqlerrm like 'a day wheel asked for%' then raise; end if;
  end;

  -- and the schedule is frozen once anyone has spun, or cycles would renumber underneath them
  begin
    perform public.save_wheel(1, 1, 'Challenge', 6, current_date - 10, 8, false,
      '[{"kind":"challenge","segments":["a","b"]}]');
    raise exception 'the schedule changed after people had spun';
  exception when others then
    if sqlerrm like 'the schedule changed%' then raise; end if;
  end;

  -- someone outside the group cannot make one
  perform set_config('test.uid', '33333333-3333-3333-3333-333333333333', true);
  begin
    perform public.save_wheel(null, 1, 'Sneaky', 5, current_date, 8, false, '[{"kind":"challenge","segments":["a","b"]}]');
    raise exception 'an outsider made a wheel';
  exception when others then
    if sqlerrm like 'an outsider made%' then raise; end if;
  end;
end $$;

-- ---- v7: who gets told it is spin day, and when
-- The hard part is that "morning" is a different moment for everyone, and that a cron
-- firing twice must not wake anyone twice.
do $$
declare n int; today_utc date := current_date;
begin
  -- Only wheel 1 is in play. The save_wheel block above leaves an 'Extra' wheel in this
  -- same group, active, starting today, on a four-day cycle, with remind_hour 9 — so on any
  -- run where Ari's local hour happens to be 9 the counts below saw two wheels come due and
  -- read it as one person being reminded twice. It failed at 16:42 UTC, which is 09:42 in
  -- Los Angeles, and passed every other hour of the day.
  update public.wheels set active = false where id <> 1;
  -- Said out loud, so a block added above this one that leaves a wheel behind fails here
  -- rather than at whatever hour its remind_hour happens to collide on.
  select count(*) into n from public.wheels where active;
  if n <> 1 then raise exception 'this block counts every wheel that comes due, and % are active', n; end if;

  -- A wheel whose cycle starts today, for two people in very different places.
  update public.profiles set tz = 'America/Los_Angeles' where username = 'ari';
  update public.profiles set tz = 'Australia/Sydney' where username = 'sam';
  delete from public.spins;
  delete from public.wheel_reminders;
  update public.wheels set starts_on = (now() at time zone 'America/Los_Angeles')::date, every_days = 5, remind_hour = 8 where id = 1;

  -- Nobody is due unless it is their own 8am, so at most one of them can match right now.
  select count(*) into n from public.wheel_due_now();
  if n > 1 then raise exception 'two people in different zones were both due at once'; end if;

  -- Pin the hour: make it 8am for Ari wherever the clock happens to be.
  update public.wheels set remind_hour = extract(hour from (now() at time zone 'America/Los_Angeles'))::int where id = 1;
  update public.profiles set tz = 'Australia/Sydney' where username = 'sam';
  delete from public.wheel_reminders;
  select count(*) into n from public.wheel_due_now() where user_id = '11111111-1111-1111-1111-111111111111';
  if n <> 1 then raise exception 'the person whose local hour matched was not due, got %', n; end if;

  -- ...and asking again returns nothing, because the reminder was already claimed.
  select count(*) into n from public.wheel_due_now();
  if n <> 0 then raise exception 'a second run would have sent the reminder twice, got %', n; end if;

  -- Someone who has already spun is not chased.
  delete from public.wheel_reminders;
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  perform public.spin(1, (now() at time zone 'America/Los_Angeles')::date);
  select count(*) into n from public.wheel_due_now() where user_id = '11111111-1111-1111-1111-111111111111';
  if n <> 0 then raise exception 'someone who had already spun was reminded'; end if;

  -- A day that is not the start of a cycle is not spin day.
  delete from public.spins; delete from public.wheel_reminders;
  update public.wheels set starts_on = (now() at time zone 'America/Los_Angeles')::date - 2 where id = 1;
  select count(*) into n from public.wheel_due_now();
  if n <> 0 then raise exception 'a reminder went out two days into a five-day cycle'; end if;

  -- A wheel switched off says nothing.
  delete from public.wheel_reminders;
  update public.wheels set starts_on = (now() at time zone 'America/Los_Angeles')::date, active = false where id = 1;
  select count(*) into n from public.wheel_due_now();
  if n <> 0 then raise exception 'an inactive wheel still sent a reminder'; end if;
  update public.wheels set active = true where id = 1;

  -- Someone with no timezone recorded still gets one, worked out in UTC.
  delete from public.wheel_reminders;
  update public.profiles set tz = null where username = 'ari';
  update public.wheels set remind_hour = extract(hour from (now() at time zone 'UTC'))::int,
                           starts_on = (now() at time zone 'UTC')::date where id = 1;
  select count(*) into n from public.wheel_due_now() where user_id = '11111111-1111-1111-1111-111111111111';
  if n <> 1 then raise exception 'someone with no timezone was skipped, got %', n; end if;
end $$;

-- ---- v8: a wheel belongs to whoever made it
do $$
declare wid bigint; n int;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  wid := public.save_wheel(null, 1, 'Ari''s wheel', 5, current_date, 8, false,
    '[{"kind":"challenge","segments":["a","b","c"]}]');

  -- Someone else in the group cannot rewrite it through the app...
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  begin
    perform public.save_wheel(wid, 1, 'Sam''s wheel now', 5, current_date, 8, false,
      '[{"kind":"challenge","segments":["easy","easier"]}]');
    raise exception 'someone else edited the wheel';
  exception when others then
    if sqlerrm = 'someone else edited the wheel' then raise; end if;
    if sqlerrm not like 'only whoever made this wheel%' then raise exception 'wrong refusal: %', sqlerrm; end if;
  end;

  -- ...but can still read what is on it, because they have to spin it.
  select count(*) into n from public.wheel_stages where wheel_id = wid;
  if n <> 1 then raise exception 'a member cannot see the slices they have to spin'; end if;

  -- The maker still can.
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  perform public.save_wheel(wid, 1, 'Renamed', 5, current_date, 8, false,
    '[{"kind":"challenge","segments":["a","b","c","d"]}]');
  if (select name from public.wheels where id = wid) <> 'Renamed' then raise exception 'the maker could not edit their own wheel'; end if;
end $$;

-- And the same from a normal seat, where row level security is what stops it.
set role app;
do $$
declare wid bigint; before text;
begin
  -- set_config(..., true) is transaction-local and each DO block is its own transaction,
  -- so the seat has to be taken before anything is read, or RLS hides the row and the
  -- checks below pass against nothing.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  select id, name into wid, before from public.wheels where name = 'Renamed';
  if wid is null then raise exception 'the wheel to test against was not visible'; end if;

  update public.wheels set name = 'taken over' where id = wid;
  if (select name from public.wheels where id = wid) <> before then raise exception 'a non-maker renamed the wheel directly'; end if;

  delete from public.wheels where id = wid;
  if not exists (select 1 from public.wheels where id = wid) then raise exception 'a non-maker deleted the wheel'; end if;

  update public.wheel_stages set segments = '["easy","easy"]' where wheel_id = wid;
  if exists (select 1 from public.wheel_stages where wheel_id = wid and segments = '["easy","easy"]'::jsonb) then
    raise exception 'a non-maker rewrote the slices directly';
  end if;

  -- Reading is still open to the group.
  if not exists (select 1 from public.wheel_stages where wheel_id = wid) then
    raise exception 'a member can no longer see the slices';
  end if;

  -- The maker can still delete their own.
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  delete from public.wheels where id = wid;
  if exists (select 1 from public.wheels where id = wid) then raise exception 'the maker could not delete their own wheel'; end if;
end $$;
reset role;

-- ---- v9: sitting a cycle out
do $$
declare wid bigint; sp public.spins; n int; rolled jsonb;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  wid := public.save_wheel(null, 1, 'Sittable', 5, current_date, 8, false,
    '[{"kind":"challenge","segments":["a","b","c"]},{"kind":"days","segments":["1","2"]}]');

  -- Sam sits this one out.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  sp := public.sit_out(wid, current_date);
  if not sp.sat_out then raise exception 'sitting out did not take'; end if;
  if sp.days_required <> 0 then raise exception 'a sat-out cycle should ask for no days, got %', sp.days_required; end if;

  -- ...which lifts the posting barrier for it, without a spin.
  -- Scoped to this wheel: earlier blocks left other wheels in the group unspun.
  select count(*) into n from public.unspun(1, '22222222-2222-2222-2222-222222222222', current_date) where id = wid;
  if n <> 0 then raise exception 'sitting out did not clear the barrier for this wheel'; end if;

  -- ...and stops the reminder chasing them.
  delete from public.wheel_reminders;
  update public.wheels set remind_hour = extract(hour from (now() at time zone 'UTC'))::int,
                           starts_on = (now() at time zone 'UTC')::date where id = wid;
  update public.profiles set tz = null;
  -- Ari, who has done nothing about it, is due; Sam, who sat out, is not. Checking both
  -- ways round, or "not reminded" would pass just as well if nobody were ever reminded.
  create temp table due_now on commit drop as select * from public.wheel_due_now();
  select count(*) into n from due_now where wheel_name = 'Sittable' and user_id = '11111111-1111-1111-1111-111111111111';
  if n <> 1 then raise exception 'the person who has not dealt with it was not reminded, got %', n; end if;
  select count(*) into n from due_now where wheel_name = 'Sittable' and user_id = '22222222-2222-2222-2222-222222222222';
  if n <> 0 then raise exception 'someone sitting out was still reminded'; end if;
  update public.wheels set starts_on = current_date where id = wid;

  -- Changing your mind the other way round is allowed: a spin overwrites a sit-out.
  sp := public.spin(wid, current_date);
  if sp.sat_out then raise exception 'spinning after sitting out left it sat out'; end if;
  if jsonb_array_length(sp.results) <> 2 then raise exception 'the spin did not actually roll'; end if;
  select count(*) into n from public.spins where wheel_id = wid and user_id = '22222222-2222-2222-2222-222222222222';
  if n <> 1 then raise exception 'expected one row per person per cycle, found %', n; end if;

  -- But not back again. Sitting out after seeing a result would be a way to walk away
  -- from an answer you did not like, which is the whole thing this design prevents.
  rolled := sp.results;
  sp := public.sit_out(wid, current_date);
  if sp.sat_out then raise exception 'a result was escaped by sitting out afterwards'; end if;
  if sp.results <> rolled then raise exception 'sitting out changed an existing result'; end if;

  -- And spinning again still cannot re-roll.
  sp := public.spin(wid, current_date);
  if sp.results <> rolled then raise exception 'a second spin rolled again'; end if;
end $$;

-- ---- v10: a post carries the challenge it was done with
do $$
declare wid bigint; sp public.spins; other public.spins;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  -- Earlier blocks left several wheels running in this group, and the barrier quite
  -- rightly blocks on all of them. Only the new one matters here.
  update public.wheels set active = false where group_id = 1;
  wid := public.save_wheel(null, 1, 'Modifier', 5, current_date, 8, false,
    '[{"kind":"challenge","segments":["decline","diamond"]}]');
  sp := public.spin(wid, current_date);

  -- Ari pins a post to his own spin: fine.
  insert into public.posts (group_id, user_id, metric, amount, video_path, day, challenge, spin_id)
    values (1, '11111111-1111-1111-1111-111111111111', 'pushups', 25, 'a.mp4', current_date, 'decline', sp.id);
  if not exists (select 1 from public.posts where spin_id = sp.id and challenge = 'decline') then
    raise exception 'the challenge did not save onto the post';
  end if;

  -- A post with no challenge at all is still fine.
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, '11111111-1111-1111-1111-111111111111', 'pushups', 25, 'b.mp4', current_date);
end $$;

-- Pinning a post to someone else's spin would fill their days, so row level security stops it.
set role app;
do $$
declare mine bigint;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  select id into mine from public.spins where user_id = '11111111-1111-1111-1111-111111111111' order by id desc limit 1;

  -- Sam sits the wheel out so the posting barrier is satisfied, leaving the spin_id rule
  -- as the only thing that can refuse this.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  perform public.sit_out((select wheel_id from public.spins where id = mine), current_date);
  begin
    insert into public.posts (group_id, user_id, metric, amount, video_path, day, challenge, spin_id)
      values (1, '22222222-2222-2222-2222-222222222222', 'pushups', 25, 'c.mp4', current_date, 'decline', mine);
    raise exception 'a post was pinned to someone else''s spin';
  exception when others then
    if sqlerrm = 'a post was pinned to someone else''s spin' then raise; end if;
  end;
end $$;
reset role;

-- ---- v11: only your own challenge counts, and swapping is a decision about the cycle
do $$
declare wid bigint; mine public.spins; theirs public.spins; got text;
begin
  update public.wheels set active = false where group_id = 1;
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  wid := public.save_wheel(null, 1, 'Whose', 5, current_date, 8, false,
    '[{"kind":"challenge","segments":["decline","knuckle"]}]');
  mine := public.spin(wid, current_date);
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  theirs := public.spin(wid, current_date);
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);

  -- Ari spun a real challenge, so he may not take anyone else's: that is only for
  -- whoever lands on the borrow slice.
  got := (select r->>'value' from jsonb_array_elements(theirs.results) r where r->>'kind' = 'challenge' limit 1);
  begin
    perform public.use_challenge(mine.id, got);
    raise exception 'a challenge was swapped without landing on the borrow slice';
  exception when others then
    if sqlerrm like 'a challenge was swapped%' then raise; end if;
    if sqlerrm not like 'the wheel did not give you%' then raise exception 'wrong refusal: %', sqlerrm; end if;
  end;
end $$;

-- ---- v12: landing on the borrow slice, and only then
do $$
declare wid bigint; mine public.spins; theirs public.spins; got text;
begin
  update public.wheels set active = false where group_id = 1;
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  -- Every slice is the borrow slice, so Ari is certain to land on it.
  wid := public.save_wheel(null, 1, 'Borrow', 5, current_date, 8, false,
    format('[{"kind":"challenge","segments":[%s,%s]}]', to_json(public.borrow_slice()), to_json(public.borrow_slice()))::jsonb);
  mine := public.spin(wid, current_date);

  -- Sam needs a real challenge to lend, so his own wheel gives him one.
  update public.wheel_stages set segments = '["decline","decline"]' where wheel_id = wid;
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  theirs := public.spin(wid, current_date);
  got := (select r->>'value' from jsonb_array_elements(theirs.results) r where r->>'kind' = 'challenge' limit 1);
  if got <> 'decline' then raise exception 'the lender did not get a real challenge, got %', got; end if;

  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);

  -- Taking something nobody got is refused, or you could hand yourself anything.
  begin
    perform public.use_challenge(mine.id, 'one finger');
    raise exception 'a made-up challenge was accepted';
  exception when others then
    if sqlerrm like 'a made-up challenge was accepted' then raise; end if;
    if sqlerrm not like 'nobody else on this wheel got%' then raise exception 'wrong refusal: %', sqlerrm; end if;
  end;

  -- Nor the borrow slice itself: landing on it is an instruction, not a challenge.
  begin
    perform public.use_challenge(mine.id, public.borrow_slice());
    raise exception 'the borrow slice was taken as a challenge';
  exception when others then
    if sqlerrm like 'the borrow slice was taken%' then raise; end if;
  end;

  -- Taking what somebody else actually got is what it is for.
  mine := public.use_challenge(mine.id, got);
  if mine.challenge_override <> got then raise exception 'the swap did not take'; end if;

  -- Somebody else cannot swap it for you.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  begin
    perform public.use_challenge(mine.id, got);
    raise exception 'someone else changed my challenge';
  exception when others then
    if sqlerrm like 'someone else changed%' then raise; end if;
    if sqlerrm not like 'that is not your spin%' then raise exception 'wrong refusal: %', sqlerrm; end if;
  end;
end $$;

\echo 'PASS: wheels schema'

-- v13: a group's rest days. All seven by default, and never nonsense.
do $$
declare gid bigint;
begin
  insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000d1') on conflict do nothing;
  insert into public.profiles (id, username) values ('00000000-0000-0000-0000-0000000000d1', 'restdays') on conflict do nothing;
  insert into public.groups (name, quotas, created_by)
    values ('every day', '[{"metric":"pushups","target":10}]', '00000000-0000-0000-0000-0000000000d1')
    returning id into gid;
  if (select active_days from public.groups where id = gid) <> array[0,1,2,3,4,5,6]::smallint[] then
    raise exception 'a group with nothing said about days should expect all seven';
  end if;

  update public.groups set active_days = array[1,3,5]::smallint[] where id = gid;
  if (select array_length(active_days, 1) from public.groups where id = gid) <> 3 then
    raise exception 'picking days did not stick';
  end if;

  begin
    update public.groups set active_days = array[]::smallint[] where id = gid;
    raise exception 'a group expecting nothing on any day should not be allowed';
  exception when check_violation then null; end;

  begin
    update public.groups set active_days = array[0,9]::smallint[] where id = gid;
    raise exception 'there is no ninth day of the week';
  exception when check_violation then null; end;
end $$;

-- v13: proof can be a picture as well as a clip.
do $$
begin
  if not (select allowed_mime_types @> array['image/*'] and allowed_mime_types @> array['video/*']
          from storage.buckets where id = 'proof') then
    raise exception 'the proof bucket should take both';
  end if;
end $$;

-- v40: the cron alert asks only about jobs that still run. An unscheduled job's failures
-- stay in the run history for a day, and v37 alerted on them as "unnamed job 3" after the
-- job had already been retired.
do $$
begin
  insert into cron.job (jobid, jobname) values (901, 'still-here'), (902, 'switched-off');
  update cron.job set active = false where jobid = 902;
  insert into cron.job_run_details (jobid, runid, status, return_message, start_time) values
    (901, 1, 'failed', 'ERROR: broken', now() - interval '1 hour'),
    (902, 2, 'failed', 'ERROR: paused', now() - interval '1 hour'),
    (903, 3, 'failed', 'ERROR: gone', now() - interval '1 hour'),   -- unscheduled: no cron.job row
    (901, 4, 'failed', 'ERROR: old', now() - interval '30 hours');
  if (select count(*) from public.cron_health()) <> 1
     or (select jobname from public.cron_health()) <> 'still-here'
     or (select failures from public.cron_health()) <> 1 then
    raise exception 'cron_health should report only scheduled, active jobs inside the window: %',
      (select json_agg(h) from public.cron_health() h);
  end if;
  delete from cron.job_run_details where jobid in (901, 902, 903);
  delete from cron.job where jobid in (901, 902);
end $$;

-- v41: the author can change a caption, and nothing the group saw moves with it.
reset role;
update public.wheels set active = false where group_id = 1;   -- no spin barrier in the way
set role app;
do $$
declare pid bigint; p public.posts;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day, caption)
    values (1, auth.uid(), 'pushups', 30, 'caption.mp4', current_date, 'before') returning id into pid;
  update public.posts set caption = 'after', amount = 999, day = current_date - 5,
    challenge = 'forged', video_path = 'swapped.mp4' where id = pid;
  select * into p from public.posts where id = pid;
  if p.caption is distinct from 'after' then
    raise exception 'a caption edit did not save, it is still %', p.caption;
  end if;
  if p.amount <> 30 or p.day <> current_date or p.video_path <> 'caption.mp4' or p.challenge is not null then
    raise exception 'something the group saw changed after posting: %', row_to_json(p);
  end if;
end $$;

-- v42: an account can exist before it has a username, and a username once taken stays.
reset role;
insert into auth.users (id, email) values ('77777777-7777-7777-7777-777777777777', 'new@example.com');
insert into public.profiles (id) values ('77777777-7777-7777-7777-777777777777');
do $$
begin
  if to_regclass('public.recovery_codes') is not null or to_regclass('public.recovery_attempts') is not null then
    raise exception 'recovery codes are gone with email resets, and their tables should be too';
  end if;
end $$;
set role app;
do $$
declare n int;
begin
  -- Somebody else cannot see an account that is not finished: it has no name to find it by.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  select count(*) into n from public.profiles where id = '77777777-7777-7777-7777-777777777777';
  if n <> 0 then raise exception 'a half-made account showed up for somebody else'; end if;

  -- Its owner can see it, and finish it.
  perform set_config('test.uid', '77777777-7777-7777-7777-777777777777', true);
  select count(*) into n from public.profiles where id = auth.uid();
  if n <> 1 then raise exception 'you should always see your own row, finished or not'; end if;
  update public.profiles set username = 'newbie' where id = auth.uid();
  if (select username from public.profiles where id = auth.uid()) is distinct from 'newbie' then
    raise exception 'claiming a username on your own unfinished account did not save';
  end if;

  -- And then it is fixed.
  begin
    update public.profiles set username = 'renamed' where id = auth.uid();
    raise exception 'a username changed after it was taken';
  exception when raise_exception then
    if sqlerrm = 'a username changed after it was taken' then raise; end if;
  end;
end $$;


reset role;
-- v43: one row per person, and it had better not be an endpoint.
do $$
declare full_id uuid := '55555555-5555-5555-5555-555555555555';
        half_id uuid := '66666666-6666-6666-6666-666666666666';
        got record;
begin
  -- The whole point of putting it in `private`: PostgREST serves public, so a view of
  -- email addresses there would be a URL that hands them out.
  if exists (select 1 from information_schema.views where table_schema = 'public' and table_name = 'people') then
    raise exception 'private.people must not have a twin in the public schema';
  end if;
  if not exists (select 1 from information_schema.views where table_schema = 'private' and table_name = 'people') then
    raise exception 'private.people is missing';
  end if;

  -- The profile row is inserted rather than left to the signup trigger: this harness
  -- applies the tables without it, so an update here would quietly touch nothing.
  insert into auth.users (id, email, email_confirmed_at) values (full_id, 'nobody@example.com', now());
  insert into public.profiles (id, username, display_name, birthday, gender)
    values (full_id, 'viewtest', 'View Test', current_date - interval '30 years', 'unsaid');

  select * into got from private.people where id = full_id;
  if got is null then raise exception 'the view has no row for somebody who exists'; end if;
  if got.email is distinct from 'nobody@example.com' then raise exception 'the address did not come through'; end if;
  if got.full_name is distinct from 'View Test' then raise exception 'the name did not come through'; end if;
  if got.username is distinct from 'viewtest' then raise exception 'the username did not come through'; end if;
  if got.gender is distinct from 'unsaid' then raise exception 'the gender did not come through'; end if;
  if got.confirmed is not true then raise exception 'confirmed should be true'; end if;
  if got.finished_setup is not true then raise exception 'a row with a username is finished'; end if;
  -- Worked out rather than stored, so it cannot go stale.
  if got.age is distinct from 30 then raise exception 'age should be 30, got %', got.age; end if;

  -- Somebody who signed up and never finished. A second account rather than unpicking the
  -- first, because v42 refuses to let a username be changed once it is taken.
  insert into auth.users (id, email) values (half_id, 'halfway@example.com');
  insert into public.profiles (id) values (half_id);

  select * into got from private.people where id = half_id;
  if got is null then raise exception 'an unfinished account should still be in the view'; end if;
  if got.finished_setup is not false then raise exception 'a row with no username is not finished'; end if;
  if got.confirmed is not false then raise exception 'an unconfirmed address is not confirmed'; end if;
  if got.email is distinct from 'halfway@example.com' then raise exception 'the address is there either way'; end if;
  if got.age is not null then raise exception 'no birthday means no age'; end if;
end $$;

-- v44: a reply stays on the post or in the chat of what it answers, and a comment's
-- replies go with it.
reset role;
update public.wheels set active = false where group_id = 1;
do $$
declare p1 bigint; p2 bigint; top bigint; rep bigint; m1 bigint; n int;
begin
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, '11111111-1111-1111-1111-111111111111', 'pushups', 10, 'r1.mp4', current_date) returning id into p1;
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, '22222222-2222-2222-2222-222222222222', 'pushups', 10, 'r2.mp4', current_date) returning id into p2;
  insert into public.comments (post_id, user_id, body) values (p1, '22222222-2222-2222-2222-222222222222', 'top') returning id into top;
  insert into public.comments (post_id, user_id, body, reply_to) values (p1, '11111111-1111-1111-1111-111111111111', 'reply', top) returning id into rep;
  begin
    insert into public.comments (post_id, user_id, body, reply_to) values (p2, '11111111-1111-1111-1111-111111111111', 'stray', top);
    raise exception 'a reply on another post went in';
  exception when raise_exception then
    if sqlerrm = 'a reply on another post went in' then raise; end if;
  end;
  delete from public.comments where id = top;
  select count(*) into n from public.comments where id = rep;
  if n <> 0 then raise exception 'a reply outlived the comment it answered'; end if;

  insert into public.messages (group_id, user_id, body) values (1, '11111111-1111-1111-1111-111111111111', 'hi') returning id into m1;
  insert into public.messages (group_id, user_id, body, reply_to) values (1, '22222222-2222-2222-2222-222222222222', 'hey', m1);
  begin
    insert into public.messages (a, b, user_id, body, reply_to)
      values ('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'elsewhere', m1);
    raise exception 'a reply in another chat went in';
  exception when raise_exception then
    if sqlerrm = 'a reply in another chat went in' then raise; end if;
  end;
  delete from public.messages where id = m1;
  select count(*) into n from public.messages where body = 'hey' and reply_to is null;
  if n <> 1 then raise exception 'a message reply should stay, quoting nothing, when the original is deleted'; end if;
end $$;

-- v45: only whoever made the group sets its forfeit, it counts from when it was set, and a
-- forfeit is marked paid by somebody else, never by the person who owed it.
reset role;
insert into public.groups (id, name, quotas, created_by) overriding system value
  values (45, 'Forfeits', '[{"metric":"pushups","target":10}]', '11111111-1111-1111-1111-111111111111');
insert into public.group_members (group_id, user_id) values
  (45, '11111111-1111-1111-1111-111111111111'), (45, '22222222-2222-2222-2222-222222222222');
do $$
begin
  if (select joined_at from public.group_members where group_id = 45 and user_id = '22222222-2222-2222-2222-222222222222') is null then
    raise exception 'a new member should be stamped with when they joined';
  end if;
end $$;
set role app;
do $$
declare g public.groups; n int;
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  begin
    update public.groups set forfeit = 'buys coffee' where id = 45;
    raise exception 'somebody who did not make the group set its forfeit';
  exception when raise_exception then
    if sqlerrm = 'somebody who did not make the group set its forfeit' then raise; end if;
  end;

  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  update public.groups set forfeit = '  buys coffee  ' where id = 45;
  select * into g from public.groups where id = 45;
  if g.forfeit is distinct from 'buys coffee' or g.forfeit_since is null then
    raise exception 'setting a forfeit should trim it and start it counting: %', row_to_json(g);
  end if;
  begin
    update public.groups set forfeit = repeat('x', 61) where id = 45;
    raise exception 'a 61 character forfeit went in';
  exception when check_violation then null;
  end;

  -- Somebody else notes that 1111 owes, then 1111 tries to clear it and cannot.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  insert into public.forfeit_settlements (group_id, user_id, day) values (45, '11111111-1111-1111-1111-111111111111', current_date - 1);
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  update public.forfeit_settlements set settled_at = now(), settled_by = auth.uid()
   where group_id = 45 and user_id = auth.uid();
  if (select settled_at from public.forfeit_settlements where group_id = 45 and day = current_date - 1) is not null then
    raise exception 'somebody marked their own forfeit paid';
  end if;
  begin
    insert into public.forfeit_settlements (group_id, user_id, day, settled_at, settled_by)
      values (45, auth.uid(), current_date - 2, now(), auth.uid());
    raise exception 'somebody wrote their own forfeit as paid';
  exception when insufficient_privilege or check_violation then null;
  end;

  -- Somebody else can.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  update public.forfeit_settlements set settled_at = now(), settled_by = auth.uid()
   where group_id = 45 and user_id = '11111111-1111-1111-1111-111111111111';
  if (select settled_by from public.forfeit_settlements where group_id = 45 and day = current_date - 1)
     is distinct from '22222222-2222-2222-2222-222222222222' then
    raise exception 'a forfeit marked paid by somebody else did not stick';
  end if;

  -- And nobody outside the group sees any of it.
  perform set_config('test.uid', '33333333-3333-3333-3333-333333333333', true);
  select count(*) into n from public.forfeit_settlements where group_id = 45;
  if n <> 0 then raise exception 'somebody outside the group can see its forfeits'; end if;

  -- Clearing the forfeit clears when it started.
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  update public.groups set forfeit = '' where id = 45;
  select * into g from public.groups where id = 45;
  if g.forfeit is not null or g.forfeit_since is not null then raise exception 'a cleared forfeit should leave nothing behind'; end if;
end $$;

-- v46: reports go in and cannot be read back, a block ends a friendship and hides nothing
-- it should not, the group's maker can take a post down, and an account can delete itself
-- along with everything hanging off it.
reset role;
insert into auth.users (id) values ('44444444-4444-4444-4444-444444444444');
insert into public.profiles (id, username) values ('44444444-4444-4444-4444-444444444444', 'leaving');
insert into public.groups (id, name, quotas, created_by) overriding system value values
  (46, 'Reports', '[{"metric":"pushups","target":10}]', '11111111-1111-1111-1111-111111111111'),
  (47, 'Alone', '[{"metric":"pushups","target":10}]', '44444444-4444-4444-4444-444444444444'),
  (48, 'Theirs', '[{"metric":"pushups","target":10}]', '44444444-4444-4444-4444-444444444444');
insert into public.group_members (group_id, user_id) values
  (46, '11111111-1111-1111-1111-111111111111'), (46, '22222222-2222-2222-2222-222222222222'), (46, '44444444-4444-4444-4444-444444444444'),
  (47, '44444444-4444-4444-4444-444444444444'),
  (48, '44444444-4444-4444-4444-444444444444'), (48, '22222222-2222-2222-2222-222222222222');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value values
  (4601, 46, '22222222-2222-2222-2222-222222222222', 'pushups', 10, '46/22222222-2222-2222-2222-222222222222/a.mp4', current_date),
  (4602, 46, '44444444-4444-4444-4444-444444444444', 'pushups', 10, '46/44444444-4444-4444-4444-444444444444/b.mp4', current_date),
  (4603, 47, '44444444-4444-4444-4444-444444444444', 'pushups', 10, '47/44444444-4444-4444-4444-444444444444/c.mp4', current_date);
insert into public.friendships (a, b) values ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444444')
  on conflict do nothing;
set role app;
do $$
declare n int;
begin
  -- A report goes in, and nobody can read it back through the API, not even who wrote it.
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason, body)
    values ('22222222-2222-2222-2222-222222222222', 'post', 4601, 46, 'harassment', 'a caption');
  insert into public.reports (user_id, what, reason) values ('44444444-4444-4444-4444-444444444444', 'user', 'spam');
  select count(*) into n from public.reports;
  if n <> 0 then raise exception 'reports can be read through the API (% visible)', n; end if;
  begin
    insert into public.reports (user_id, what, reason) values ('11111111-1111-1111-1111-111111111111', 'user', 'spam');
    raise exception 'somebody reported themselves';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.reports (by_user, user_id, what, reason)
      values ('22222222-2222-2222-2222-222222222222', '44444444-4444-4444-4444-444444444444', 'user', 'spam');
    raise exception 'a report went in under somebody else''s name';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.reports (user_id, what, reason) values ('44444444-4444-4444-4444-444444444444', 'user', 'because');
    raise exception 'a report went in with a reason nobody offered';
  exception when check_violation then null;
  end;

  -- Blocking ends the friendship and is visible only to whoever did it.
  insert into public.blocks (user_id) values ('44444444-4444-4444-4444-444444444444');
  select count(*) into n from public.friendships where b = '44444444-4444-4444-4444-444444444444';
  if n <> 0 then raise exception 'a block left the friendship standing'; end if;
  perform set_config('test.uid', '44444444-4444-4444-4444-444444444444', true);
  select count(*) into n from public.blocks;
  if n <> 0 then raise exception 'somebody can see who has blocked them'; end if;

  -- Only the group's maker takes other people's posts down.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  delete from public.posts where id = 4602;
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  select count(*) into n from public.posts where id = 4602;
  if n <> 1 then raise exception 'a member who did not make the group took somebody else''s post down'; end if;
  delete from public.posts where id = 4601;
  select count(*) into n from public.posts where id = 4601;
  if n <> 0 then raise exception 'the group''s maker could not take a post down'; end if;

  -- Every file somebody uploaded, including in a group they cannot see any more.
  perform set_config('test.uid', '44444444-4444-4444-4444-444444444444', true);
  select count(*) into n from public.my_files();
  if n <> 2 then raise exception 'my_files() should list both of leaving''s clips, got %', n; end if;

  -- Deleting the account takes the account, its posts, and the group nobody else is in,
  -- and leaves a group other people are still in standing.
  perform public.delete_account();
end $$;
reset role;
do $$
declare n int;
begin
  if exists (select 1 from auth.users where id = '44444444-4444-4444-4444-444444444444') then raise exception 'the account is still there'; end if;
  if exists (select 1 from public.profiles where id = '44444444-4444-4444-4444-444444444444') then raise exception 'the profile is still there'; end if;
  select count(*) into n from public.posts where user_id = '44444444-4444-4444-4444-444444444444';
  if n <> 0 then raise exception '% posts outlived the account', n; end if;
  if exists (select 1 from public.groups where id = 47) then raise exception 'a group with nobody left in it outlived its maker'; end if;
  if not exists (select 1 from public.groups where id = 48) then raise exception 'a group other people are in went with its maker'; end if;
  -- The reports about them stay, for whoever is looking into it.
  select count(*) into n from public.reports where user_id = '44444444-4444-4444-4444-444444444444';
  if n <> 1 then raise exception 'reports about a deleted account went with it'; end if;
  select count(*) into n from private.open_reports;
  if n <> 2 then raise exception 'open_reports should show both reports, got %', n; end if;
end $$;

-- Somebody signed out cannot delete anything.
set role app;
do $$
begin
  perform set_config('test.uid', '', true);
  perform public.delete_account();
  raise exception 'delete_account ran with nobody signed in';
exception when raise_exception then
  if sqlerrm <> 'not signed in' then raise; end if;
end $$;
reset role;

-- v48: a comment or a message can be edited for 15 minutes, by whoever wrote it, and only
-- its words change. After that, or by anybody else, it stays as it was said.
set role app;
do $$
declare c bigint; old_c bigint; m bigint; p bigint; n int; row public.comments; mrow public.messages;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  select id into p from public.posts where group_id = 1 limit 1;
  insert into public.comments (post_id, user_id, body) values (p, auth.uid(), 'typo') returning id into c;
  update public.comments set body = 'fixed', post_id = -1, user_id = '22222222-2222-2222-2222-222222222222' where id = c;
  select * into row from public.comments where id = c;
  if row.body <> 'fixed' then raise exception 'an edit within 15 minutes did not save'; end if;
  if row.edited_at is null then raise exception 'an edited comment does not say it was edited'; end if;
  if row.post_id <> p or row.user_id <> auth.uid() then raise exception 'an edit moved the comment or changed who wrote it'; end if;

  insert into public.messages (group_id, user_id, body) values (1, auth.uid(), 'helo') returning id into m;
  update public.messages set body = 'hello' where id = m;
  select * into mrow from public.messages where id = m;
  if mrow.body <> 'hello' or mrow.edited_at is null then raise exception 'a message edit within 15 minutes did not save'; end if;

  -- Somebody else's: the policy does not let them touch it, so nothing changes.
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  update public.messages set body = 'rewritten' where id = m;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'somebody edited a message that was not theirs'; end if;
end $$;
reset role;
-- An old one: written 20 minutes ago (put in as the owner, which the app cannot do).
insert into public.comments (post_id, user_id, body, created_at)
  select id, '11111111-1111-1111-1111-111111111111', 'said a while ago', now() - interval '20 minutes'
  from public.posts where group_id = 1 limit 1;
set role app;
do $$
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  update public.comments set body = 'too late' where body = 'said a while ago';
  raise exception 'a comment was edited after 15 minutes';
exception when raise_exception then
  if sqlerrm <> 'too late to edit' then raise; end if;
end $$;
reset role;

-- v50: a file moves to R2 only when the copy script moves it. Somebody editing their own
-- post cannot point it at a different file, or say it is somewhere it is not.
set role app;
do $$
declare pid bigint; p public.posts; n int;
begin
  perform set_config('test.uid', '11111111-1111-1111-1111-111111111111', true);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (1, auth.uid(), 'pushups', 10, '1/11111111-1111-1111-1111-111111111111/r2.mov', current_date) returning id into pid;
  update public.posts set video_path = 'elsewhere.mp4', video_store = 'r2', legacy_video_path = 'x', caption = 'moved?' where id = pid;
  select * into p from public.posts where id = pid;
  if p.video_path <> '1/11111111-1111-1111-1111-111111111111/r2.mov' or p.video_store is not null or p.legacy_video_path is not null then
    raise exception 'an author moved their own post''s file: %', row_to_json(p);
  end if;
  if p.caption is distinct from 'moved?' then raise exception 'the caption edit beside it was lost'; end if;
  -- The service role is the copy script, and it is let through. Only the file moves.
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  update public.posts set video_path = '1/11111111-1111-1111-1111-111111111111/r2.mp4', video_store = 'r2',
    legacy_video_path = p.video_path, amount = 999 where id = pid;
  select * into p from public.posts where id = pid;
  if p.video_path <> '1/11111111-1111-1111-1111-111111111111/r2.mp4' or p.video_store <> 'r2'
     or p.legacy_video_path <> '1/11111111-1111-1111-1111-111111111111/r2.mov' then
    raise exception 'the copy script could not point a post at its new file: %', row_to_json(p);
  end if;
  if p.amount <> 10 then raise exception 'the service role changed what the group saw'; end if;
  perform set_config('request.jwt.claims', '', true);
  begin
    update public.posts set video_store = 'somewhere' where id = pid;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    update public.posts set video_store = 'somewhere' where id = pid;
    raise exception 'a post was put in a store that does not exist';
  exception when check_violation then null;
  end;
  perform set_config('request.jwt.claims', '', true);
  -- Deleting the account removes it from R2, so it is listed as being there.
  select count(*) into n from public.my_files() f where f.bucket = 'r2' and f.path = '1/11111111-1111-1111-1111-111111111111/r2.mp4';
  if n <> 1 then raise exception 'my_files() does not say the clip is on R2'; end if;
  delete from public.posts where id = pid;
end $$;
reset role;


-- ---- the record of agreeing (v51)
-- Written by the database from the request, kept whatever happens to the account, and not
-- open to change by anybody: it is only proof if nobody could have edited it.
set role app;
do $$
declare n int; at timestamptz;
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  perform set_config('request.headers', '{"x-forwarded-for": "203.0.113.7, 10.0.0.1", "user-agent": "TestPhone/1"}', true);
  at := public.record_consent('2026-10-15', 'reaccept', repeat('a', 64), 'quota-test');
  select count(*) into n from public.consents where user_id = auth.uid() and method = 'reaccept'
     and ip = '203.0.113.7' and user_agent = 'TestPhone/1' and terms_version = '2026-10-15' and accepted_at = at;
  if n <> 1 then raise exception 'agreeing did not write its record, with where it came from'; end if;
  if (select terms_version from public.profiles where id = auth.uid()) is distinct from '2026-10-15' then
    raise exception 'the profile does not say what was agreed';
  end if;
  -- Refused, or let through to no rows at all: either way it is all still there as it was.
  begin update public.consents set accepted_at = now() - interval '1 year' where user_id = auth.uid();
  exception when insufficient_privilege or raise_exception then null; end;
  begin delete from public.consents where user_id = auth.uid();
  exception when insufficient_privilege or raise_exception then null; end;
  if (select count(*) from public.consents where user_id = auth.uid() and accepted_at = at) <> 1 then
    raise exception 'an agreement was changed or deleted by the account it is about';
  end if;
  -- The test role here has every table privilege, which the real one does not; what stands
  -- between a real account and writing its own record is checked below with has_table_privilege.
end $$;
reset role;
do $$
begin
  if has_table_privilege('authenticated', 'public.consents', 'INSERT') or has_table_privilege('authenticated', 'public.consents', 'UPDATE')
     or has_table_privilege('authenticated', 'public.consents', 'DELETE') or has_table_privilege('anon', 'public.consents', 'SELECT') then
    raise exception 'an account could write, change or remove an agreement directly, or anyone could read them';
  end if;
  if has_function_privilege('anon', 'public.record_consent(text, text, text, text)', 'EXECUTE') then
    raise exception 'record_consent is open to the anon key';
  end if;
end $$;
reset role;
do $$
begin
  begin
    delete from public.consents;
    raise exception 'even the owner deleted an agreement';
  exception when raise_exception then
    if sqlerrm = 'even the owner deleted an agreement' then raise; end if;
  end;
end $$;
\echo PASS: agreements are kept


-- ---- the agreements screen (v52): moderators see everybody, nobody else sees anything
set role app;
do $$
declare n int;
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  if public.am_moderator() then raise exception 'somebody who is not a moderator is told they are'; end if;
  begin
    perform * from public.admin_agreements();
    raise exception 'a non-moderator read everybody''s agreements';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
insert into public.moderators values ('22222222-2222-2222-2222-222222222222') on conflict do nothing;
set role app;
do $$
declare n int; h jsonb;
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  if not public.am_moderator() then raise exception 'a moderator is not told so'; end if;
  select count(*) into n from public.admin_agreements();
  if n < 1 then raise exception 'a moderator sees nobody'; end if;
  select history into h from public.admin_agreements() where user_id = '22222222-2222-2222-2222-222222222222';
  if jsonb_array_length(h) < 1 or h->0->>'ip' is distinct from '203.0.113.7' then
    raise exception 'the history does not carry the record: %', h;
  end if;
end $$;
reset role;
delete from public.moderators where user_id = '22222222-2222-2222-2222-222222222222';
\echo PASS: the agreements screen


-- ---- live numbers (v53): counts for anybody with the page, and the table behind
-- "active" is nobody's to read
set role app;
do $$
begin
  perform set_config('test.uid', '22222222-2222-2222-2222-222222222222', true);
  perform public.seen();
  perform public.seen();                   -- twice is still one row
  -- This test role is handed every table outright, so the table is reachable here: what
  -- stands in the way is RLS with no policy, which lets nothing through.
  if exists (select 1 from public.last_seen) then raise exception 'the last-seen table is readable by the app'; end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.last_seen where user_id = '22222222-2222-2222-2222-222222222222') <> 1 then
    raise exception 'seen() did not leave exactly one row';
  end if;
  if has_table_privilege('authenticated', 'public.last_seen', 'select') or has_table_privilege('anon', 'public.last_seen', 'select') then
    raise exception 'the last-seen table is granted to the app''s roles';
  end if;
  if not has_function_privilege('anon', 'public.quota_numbers(timestamptz)', 'EXECUTE') then
    raise exception 'the numbers page cannot read the numbers without signing in';
  end if;
  if has_function_privilege('anon', 'public.seen()', 'EXECUTE') then
    raise exception 'somebody signed out can mark themselves active';
  end if;
end $$;
-- Counted here, as the owner, to compare with: the app's own reads only see what its
-- policies allow, and the point of the numbers is that they are everybody's.
select set_config('test.posts', (select count(*) from public.posts)::text, false);
set role anon;
do $$
declare s jsonb;
begin
  s := public.quota_numbers(now() - interval '1 hour');
  if (s->>'posts_total')::int is distinct from current_setting('test.posts')::int then raise exception 'posts_total is wrong: %', s; end if;
  if (s->>'active_today')::int < 1 or (s->>'active_now')::int < 1 then raise exception 'somebody seen just now is not active: %', s; end if;
  if (s->>'users_total')::int < 1 then raise exception 'users_total is wrong: %', s; end if;
  -- Counts and nothing else.
  if exists (select 1 from jsonb_object_keys(s) k where k not in ('posts_total','posts_today','posters_today','users_total','users_new_today','active_today','active_now','at')) then
    raise exception 'the numbers carry more than numbers: %', s;
  end if;
  -- A "since" a year back is not a day: it is taken as midnight instead.
  s := public.quota_numbers(now() - interval '400 days');
  if (s->>'posts_today')::int > (s->>'posts_total')::int then raise exception 'today is more than ever: %', s; end if;
end $$;
reset role;
\echo PASS: live numbers


-- ---- mutual friends and "Seen" (v54)
insert into auth.users (id) values ('a1000000-0000-0000-0000-000000000001'), ('b1000000-0000-0000-0000-000000000002'),
  ('c1000000-0000-0000-0000-000000000003'), ('d1000000-0000-0000-0000-000000000004'), ('e1000000-0000-0000-0000-000000000005');
insert into public.profiles (id, username) values ('a1000000-0000-0000-0000-000000000001', 'mf_me'), ('b1000000-0000-0000-0000-000000000002', 'mf_bo'),
  ('c1000000-0000-0000-0000-000000000003', 'mf_cy'), ('d1000000-0000-0000-0000-000000000004', 'mf_them'), ('e1000000-0000-0000-0000-000000000005', 'mf_nobody');
-- Me: friends with bo and cy. Them: friends with bo, cy and nobody. Nobody: friends with them only.
insert into public.friendships (a, b) select least(x::uuid, y::uuid), greatest(x::uuid, y::uuid) from (values
  ('a1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002'),
  ('a1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003'),
  ('d1000000-0000-0000-0000-000000000004', 'b1000000-0000-0000-0000-000000000002'),
  ('d1000000-0000-0000-0000-000000000004', 'c1000000-0000-0000-0000-000000000003'),
  ('d1000000-0000-0000-0000-000000000004', 'e1000000-0000-0000-0000-000000000005')) v(x, y);
insert into public.groups (id, name, quotas) overriding system value values (9054, 'Seen test', '[{"metric":"pushups","target":5}]');
insert into public.group_members values (9054, 'a1000000-0000-0000-0000-000000000001'), (9054, 'b1000000-0000-0000-0000-000000000002'),
  (9054, 'c1000000-0000-0000-0000-000000000003');
set role app;
do $$
declare r record; n int;
begin
  perform set_config('test.uid', 'a1000000-0000-0000-0000-000000000001', true);
  select * into r from public.mutual_friends(array['d1000000-0000-0000-0000-000000000004', 'e1000000-0000-0000-0000-000000000005',
    'a1000000-0000-0000-0000-000000000001']::uuid[]) where id = 'd1000000-0000-0000-0000-000000000004';
  if r.friends is distinct from array['b1000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000003']::uuid[] then
    raise exception 'the friends in common are wrong: %', r.friends;
  end if;
  -- Their other friend is not mine, so it never comes back; nor does anybody with none in
  -- common, nor me.
  select count(*) into n from public.mutual_friends(array['d1000000-0000-0000-0000-000000000004', 'e1000000-0000-0000-0000-000000000005',
    'a1000000-0000-0000-0000-000000000001']::uuid[]);
  if n <> 1 then raise exception 'people with nothing in common came back: %', n; end if;
  if exists (select 1 from public.mutual_friends(array['d1000000-0000-0000-0000-000000000004']::uuid[]) m, unnest(m.friends) f
              where f = 'e1000000-0000-0000-0000-000000000005') then
    raise exception 'a friend of theirs who is not mine came back';
  end if;

  -- Reading a chat: stamped by the server whatever the phone says.
  perform set_config('test.uid', 'b1000000-0000-0000-0000-000000000002', true);
  insert into public.chat_reads (user_id, chat, seen_at) values ('b1000000-0000-0000-0000-000000000002', 'g:9054', '2000-01-01');
  insert into public.chat_reads (user_id, chat, seen_at) values ('b1000000-0000-0000-0000-000000000002', 'u:a1000000-0000-0000-0000-000000000001', '2000-01-01');
  perform set_config('test.uid', 'a1000000-0000-0000-0000-000000000001', true);
  select count(*) into n from public.chat_seen('g:9054');
  if n <> 2 then raise exception 'a group chat should list the two others in it: %', n; end if;
  select * into r from public.chat_seen('g:9054') where user_id = 'b1000000-0000-0000-0000-000000000002';
  if r.seen_at is null or r.seen_at < now() - interval '1 minute' then raise exception 'a read was not stamped by the server: %', r.seen_at; end if;
  if (select seen_at from public.chat_seen('g:9054') where user_id = 'c1000000-0000-0000-0000-000000000003') is not null then
    raise exception 'somebody who never opened the chat has seen it';
  end if;
  select * into r from public.chat_seen('u:b1000000-0000-0000-0000-000000000002');
  if r.user_id is distinct from 'b1000000-0000-0000-0000-000000000002'::uuid or r.seen_at is null then
    raise exception 'their read of our private chat did not come back: %', r;
  end if;
  -- A chat you are not in says nothing.
  if exists (select 1 from public.chat_seen('g:1')) then raise exception 'a group you are not in shows who read it'; end if;
end $$;
reset role;
-- Turned off: they vanish from everybody else's "Seen", and whoever turns it off sees nobody's.
update public.profiles set hide_seen = true where id = 'b1000000-0000-0000-0000-000000000002';
set role app;
do $$
begin
  perform set_config('test.uid', 'a1000000-0000-0000-0000-000000000001', true);
  if exists (select 1 from public.chat_seen('g:9054') where user_id = 'b1000000-0000-0000-0000-000000000002')
     or exists (select 1 from public.chat_seen('u:b1000000-0000-0000-0000-000000000002')) then
    raise exception 'somebody who turned Seen off still shows';
  end if;
  perform set_config('test.uid', 'b1000000-0000-0000-0000-000000000002', true);
  if exists (select 1 from public.chat_seen('g:9054')) then raise exception 'somebody with Seen off still sees everybody else''s'; end if;
end $$;
reset role;
do $$
begin
  if has_column_privilege('authenticated', 'public.profiles', 'hide_seen', 'select') then
    raise exception 'whether somebody turned Seen off is readable by everyone';
  end if;
  if has_function_privilege('anon', 'public.chat_seen(text)', 'EXECUTE') or has_function_privilege('anon', 'public.mutual_friends(uuid[])', 'EXECUTE') then
    raise exception 'somebody signed out can ask who read what or who knows whom';
  end if;
end $$;
\echo PASS: mutual friends and Seen

-- v55: when somebody was shown the walkthrough. Their own to read and to set, nobody else's
-- to see or touch. The accounts above were made after the column was, so all start at null.
set role app;
do $$
declare got timestamptz; n int;
begin
  perform set_config('test.uid', 'a1000000-0000-0000-0000-000000000001', true);
  if (select tour_seen_at from public.my_profile()) is not null then raise exception 'a new account starts out having seen the walkthrough'; end if;
  update public.profiles set tour_seen_at = now() where id = auth.uid();
  if (select tour_seen_at from public.my_profile()) is null then raise exception 'you cannot mark the walkthrough seen on your own account'; end if;
  -- Somebody else's: the row is not yours to edit, so nothing changes.
  update public.profiles set tour_seen_at = now() where id = 'b1000000-0000-0000-0000-000000000002';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'you can mark the walkthrough seen on somebody else''s account'; end if;
end $$;
reset role;
do $$
begin
  if (select tour_seen_at from public.profiles where id = 'b1000000-0000-0000-0000-000000000002') is not null then
    raise exception 'somebody else''s walkthrough was marked seen';
  end if;
  if has_column_privilege('authenticated', 'public.profiles', 'tour_seen_at', 'select') then
    raise exception 'whether somebody has seen the walkthrough is readable by everyone';
  end if;
end $$;
\echo PASS: the walkthrough, once per account

-- ---- v56: moderation. A report hides, a moderator decides, strikes add up to a suspension.
reset role;
insert into auth.users (id) values
  ('56000000-0000-0000-0000-000000000001'),  -- posts things
  ('56000000-0000-0000-0000-000000000002'),  -- reports them
  ('56000000-0000-0000-0000-000000000003'),  -- another member, who should stop seeing them
  ('56000000-0000-0000-0000-000000000004'),  -- a moderator, not in the group
  ('56000000-0000-0000-0000-000000000005');  -- a second reporter
insert into public.profiles (id, username, display_name) values
  ('56000000-0000-0000-0000-000000000001', 'm_poster', 'Pat'),
  ('56000000-0000-0000-0000-000000000002', 'm_reporter', 'Rae'),
  ('56000000-0000-0000-0000-000000000003', 'm_member', 'Mo'),
  ('56000000-0000-0000-0000-000000000004', 'm_mod', 'Ari'),
  ('56000000-0000-0000-0000-000000000005', 'm_reporter2', 'Rob');
insert into public.moderators values ('56000000-0000-0000-0000-000000000004');
insert into public.groups (id, name, quotas) overriding system value values (56, 'Lifters', '[{"metric":"pushups","target":10}]');
insert into public.group_members (group_id, user_id) values (56, '56000000-0000-0000-0000-000000000001'),
  (56, '56000000-0000-0000-0000-000000000002'), (56, '56000000-0000-0000-0000-000000000003'), (56, '56000000-0000-0000-0000-000000000005');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value values
  (5601, 56, '56000000-0000-0000-0000-000000000001', 'pushups', 10, '56/p/1.mp4', current_date),
  (5602, 56, '56000000-0000-0000-0000-000000000001', 'pushups', 10, '56/p/2.mp4', current_date),
  (5603, 56, '56000000-0000-0000-0000-000000000001', 'pushups', 10, '56/p/3.mp4', current_date),
  (5604, 56, '56000000-0000-0000-0000-000000000001', 'pushups', 10, '56/p/4.mp4', current_date);
insert into public.comments (id, post_id, user_id, body) overriding system value
  values (5601, 5602, '56000000-0000-0000-0000-000000000001', 'a comment');
grant select, insert, update, delete on public.strikes to app;
-- Reports from the v46 checks above are closed first, so the cards below are only these.
update public.reports set resolved_at = now(), resolution = 'kept' where resolved_at is null;
set role app;

do $$
declare n int; x jsonb; r1 bigint; r2 bigint; r3 bigint;
begin
  -- A report hides the post from the group at once.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('56000000-0000-0000-0000-000000000001', 'post', 5601, 56, 'spam'); r1 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000003', true);
  if exists (select 1 from public.posts where id = 5601) then raise exception 'a reported post is still visible to the group'; end if;
  if not exists (select 1 from public.posts where id = 5602) then raise exception 'reporting one post hid another'; end if;
  -- ...but its numbers still count for the day.
  if not exists (select 1 from public.held_posts() where id = 5601 and amount = 10) then raise exception 'a post under review stopped counting for the group'; end if;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  if not exists (select 1 from public.posts where id = 5601 and hidden_at is not null) then raise exception 'the owner cannot see their own post under review'; end if;
  -- The owner cannot un-hide it.
  update public.posts set hidden_at = null, caption = 'edited' where id = 5601;
  if not exists (select 1 from public.posts where id = 5601 and hidden_at is not null and caption = 'edited') then raise exception 'the owner cleared hidden_at, or could not edit the caption'; end if;
  -- Nobody but a moderator reads reports, or the cards.
  if exists (select 1 from public.reports) then raise exception 'a non-moderator can read reports'; end if;
  begin perform public.mod_reports('open'); raise exception 'mod_reports ran for a non-moderator';
  exception when sqlstate '42501' then null; end;
  begin perform public.moderate_report(r1, 'kept'); raise exception 'moderate_report ran for a non-moderator';
  exception when sqlstate '42501' then null; end;
  if public.mod_open_count() <> 0 then raise exception 'the badge count leaks to a non-moderator'; end if;

  -- A moderator outside the group sees it, and the report.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  if not exists (select 1 from public.posts where id = 5601) then raise exception 'a moderator cannot see the reported post'; end if;
  if exists (select 1 from public.posts where id = 5602) then raise exception 'a moderator sees ordinary posts in groups they are not in'; end if;
  if (select count(*) from public.reports where thing_id = 5601) <> 1 then raise exception 'a moderator cannot read reports'; end if;
  x := public.mod_reports('open');
  if jsonb_array_length(x) <> 1 or x->0->>'poster_name' <> 'Pat' or x->0->>'group_name' <> 'Lifters' then raise exception 'mod_reports card is wrong: %', x; end if;
  if x::text ~* 'email' and x::text !~ 'email_(sent_at|error)' then raise exception 'mod_reports exposes an email'; end if;
  if public.mod_open_count() <> 1 then raise exception 'badge count wrong'; end if;

  -- Keep it up: back, closed as kept, no strike.
  x := public.moderate_report(r1, 'kept');
  if (x->>'strike_no') is not null or (x->>'suspended')::boolean then raise exception 'keeping it up struck somebody: %', x; end if;
  if (select resolution from public.reports where id = r1) <> 'kept' then raise exception 'not closed as kept'; end if;
  if (select decided_by from public.reports where id = r1) <> auth.uid() then raise exception 'who decided was not recorded'; end if;
  begin perform public.moderate_report(r1, 'removed'); raise exception 'decided twice';
  exception when sqlstate 'P0001' then if sqlerrm not like '%already been decided%' then raise; end if; end;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000003', true);
  if not exists (select 1 from public.posts where id = 5601) then raise exception 'kept, but still hidden from the group'; end if;
  if public.active_strikes('56000000-0000-0000-0000-000000000001') <> 0 then raise exception 'a strike from keeping it up'; end if;

  -- Reported again, by two people: one card, both closed by one decision.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('56000000-0000-0000-0000-000000000001', 'post', 5601, 56, 'harassment'); r2 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000005', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('56000000-0000-0000-0000-000000000001', 'post', 5601, 56, 'harassment'); r3 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.mod_reports('open');
  if jsonb_array_length(x) <> 1 or (x->0->>'n')::int <> 2 then raise exception 'two reports on one post are not one card: %', x; end if;
  x := public.moderate_report(r2, 'removed', 'its rude', 'Your post was rude.', false);
  if (x->>'strike_no')::int <> 1 or (x->>'suspended')::boolean then raise exception 'first take-down should be strike 1: %', x; end if;
  if jsonb_array_length(x->'reporters') <> 2 then raise exception 'both reporters should be thanked: %', x; end if;
  if exists (select 1 from public.reports where id in (r2, r3) and resolution is distinct from 'removed') then raise exception 'not every report on it closed'; end if;
  if (select polished_reason from public.reports where id = r3) <> 'Your post was rude.' then raise exception 'reason not kept'; end if;
  x := public.mod_reports('done');
  if (select count(*) from jsonb_array_elements(x) e where e->>'resolution' = 'removed' and e->>'decided_by_name' = 'Ari') <> 1 then raise exception 'done list wrong: %', x; end if;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  if exists (select 1 from public.posts where id = 5601) then raise exception 'the owner can still see a post that was taken down'; end if;
  if exists (select 1 from public.held_posts() where id = 5601) then raise exception 'a removed post still counts'; end if;

  -- The comment, then a self-harm report: taken down, no strike.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('56000000-0000-0000-0000-000000000001', 'comment', 5601, 56, 'self_harm'); r1 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000003', true);
  if exists (select 1 from public.comments where id = 5601) then raise exception 'a reported comment is still visible'; end if;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.moderate_report(r1, 'removed', null, null, true);
  if (x->>'strike_no') is not null or (x->>'suspended')::boolean or not (x->>'self_harm')::boolean then raise exception 'self-harm struck or suspended: %', x; end if;
  if public.active_strikes('56000000-0000-0000-0000-000000000001') <> 1 then raise exception 'self-harm added a strike'; end if;

  -- Two more take-downs: a final warning, then a suspension.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('56000000-0000-0000-0000-000000000001', 'post', 5602, 56, 'spam'); r1 := currval(pg_get_serial_sequence('public.reports', 'id'));
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('56000000-0000-0000-0000-000000000001', 'post', 5603, 56, 'spam'); r2 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.moderate_report(r1, 'removed', 'x', 'X.', false);
  if (x->>'strike_no')::int <> 2 or (x->>'suspended')::boolean then raise exception 'second take-down should be strike 2: %', x; end if;
  x := public.moderate_report(r2, 'removed', 'x', 'X.', false);
  if (x->>'strike_no')::int <> 3 or not (x->>'suspended')::boolean then raise exception 'third take-down should suspend: %', x; end if;
  if not public.is_suspended('56000000-0000-0000-0000-000000000001') then raise exception 'not suspended'; end if;

  -- Suspended: nothing new, enforced here rather than in the app.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  begin
    insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (56, auth.uid(), 'pushups', 5, '56/p/9.mp4', current_date);
    raise exception 'a suspended account posted';
  exception when insufficient_privilege then null; end;
  begin insert into public.comments (post_id, user_id, body) values (5604, auth.uid(), 'hi'); raise exception 'a suspended account commented';
  exception when insufficient_privilege then null; end;
  begin insert into public.messages (group_id, user_id, body) values (56, auth.uid(), 'hi'); raise exception 'a suspended account messaged';
  exception when insufficient_privilege then null; end;
  begin insert into public.stories (user_id, kind, body) values (auth.uid(), 'text', 'hi'); raise exception 'a suspended account posted a story';
  exception when insufficient_privilege then null; end;
  -- ...and cannot lift it themselves.
  update public.profiles set suspended_at = null where id = auth.uid();
  if not public.is_suspended(auth.uid()) then raise exception 'a suspended account lifted its own suspension'; end if;
  begin perform public.lift_suspension(auth.uid()); raise exception 'lift_suspension ran for a non-moderator';
  exception when sqlstate '42501' then null; end;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  perform public.lift_suspension('56000000-0000-0000-0000-000000000001');
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  insert into public.comments (post_id, user_id, body) values (5604, auth.uid(), 'back');

  -- Serious skips the count.
  reset role;
  delete from public.strikes where user_id = '56000000-0000-0000-0000-000000000001';
  set role app;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('56000000-0000-0000-0000-000000000001', 'post', 5604, 56, 'sexual'); r1 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.moderate_report(r1, 'removed', 'x', 'X.', true);
  if (x->>'strike_no')::int <> 1 or not (x->>'suspended')::boolean then raise exception 'serious should suspend on the first strike: %', x; end if;

  -- A report on somebody else's post, by its number, hides nothing.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000003', true);
  insert into public.reports (user_id, what, thing_id, reason) values ('aaaaaaaa-0000-0000-0000-000000000001', 'post', 900, 'spam');
end $$;

-- The rules for what a strike leads to, on their own.
do $$
begin
  if (select (x.strike, x.strike_no, x.suspend)::text from public.strike_outcome(0, false, false) x) <> '(t,1,f)' then raise exception 'strike 1 wrong'; end if;
  if (select (x.strike, x.strike_no, x.suspend)::text from public.strike_outcome(1, false, false) x) <> '(t,2,f)' then raise exception 'strike 2 wrong'; end if;
  if (select (x.strike, x.strike_no, x.suspend)::text from public.strike_outcome(2, false, false) x) <> '(t,3,t)' then raise exception 'strike 3 should suspend'; end if;
  if (select (x.strike, x.strike_no, x.suspend)::text from public.strike_outcome(0, true, false) x) <> '(t,1,t)' then raise exception 'serious should suspend'; end if;
  if (select (x.strike, x.strike_no, x.suspend)::text from public.strike_outcome(2, true, true) x) <> '(f,,f)' then raise exception 'self-harm should never strike'; end if;
end $$;

-- Ten reports a day, and the eleventh says so in words.
do $$
declare i int;
begin
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000005', true);
  -- One already from earlier in this file.
  for i in 1..9 loop
    insert into public.reports (user_id, what, reason) values ('56000000-0000-0000-0000-000000000003', 'user', 'spam');
  end loop;
  begin
    insert into public.reports (user_id, what, reason) values ('56000000-0000-0000-0000-000000000003', 'user', 'spam');
    raise exception 'an eleventh report went through';
  exception when sqlstate 'P0001' then
    if sqlerrm not like 'You''ve sent a lot of reports today%' then raise; end if;
  end;
end $$;
reset role;
do $$
begin
  if exists (select 1 from public.posts where id = 900 and hidden_at is not null) then
    raise exception 'a report by number hid a post the reporter cannot see';
  end if;
end $$;
\echo PASS: moderation

-- ---- v57: a moderator's own name, and nothing under review can be deleted by its owner.
reset role;
update public.moderators set name = 'Ari' where user_id = '56000000-0000-0000-0000-000000000004';
insert into auth.users (id) values ('57000000-0000-0000-0000-000000000006');
insert into public.profiles (id, username, display_name) values ('57000000-0000-0000-0000-000000000006', 'm_mod2', 'JDoesPushups');
insert into public.moderators (user_id, name) values ('57000000-0000-0000-0000-000000000006', 'Justin');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value values
  (5701, 56, '56000000-0000-0000-0000-000000000001', 'pushups', 10, '56/p/71.mp4', current_date);
insert into public.comments (id, post_id, user_id, body) overriding system value
  values (5701, 5701, '56000000-0000-0000-0000-000000000001', 'a comment to report');
insert into public.messages (id, group_id, user_id, body) overriding system value
  values (5701, 56, '56000000-0000-0000-0000-000000000001', 'a message to report');
insert into public.stories (id, user_id, kind, body) overriding system value
  values (5701, '56000000-0000-0000-0000-000000000001', 'text', 'a story to report');
set role app;

do $$
declare x jsonb; r bigint; n int;
begin
  -- Named as the moderators are named, not by whatever display name they post under.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  if public.mod_names() <> array['Justin'] then raise exception 'Ari should see "Justin", saw %', public.mod_names(); end if;
  perform set_config('test.uid', '57000000-0000-0000-0000-000000000006', true);
  if public.mod_names() <> array['Ari'] then raise exception 'Justin should see "Ari", saw %', public.mod_names(); end if;

  -- Reported: the owner can delete none of the four while it waits.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('56000000-0000-0000-0000-000000000001', 'post', 5701, 56, 'spam'),
    ('56000000-0000-0000-0000-000000000001', 'comment', 5701, 56, 'spam'),
    ('56000000-0000-0000-0000-000000000001', 'message', 5701, 56, 'spam'),
    ('56000000-0000-0000-0000-000000000001', 'story', 5701, null, 'spam');
  r := currval(pg_get_serial_sequence('public.reports', 'id')) - 3;   -- the post's
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  delete from public.comments where id = 5701;
  delete from public.messages where id = 5701;
  delete from public.stories where id = 5701;
  delete from public.posts where id = 5701;
  reset role;
  select (select count(*) from public.posts where id = 5701) + (select count(*) from public.comments where id = 5701)
       + (select count(*) from public.messages where id = 5701) + (select count(*) from public.stories where id = 5701) into n;
  set role app;
  if n <> 4 then raise exception 'an owner deleted something under review (% of 4 left)', n; end if;

  -- Decided by Justin, and Done says so by his moderator name.
  perform set_config('test.uid', '57000000-0000-0000-0000-000000000006', true);
  perform public.moderate_report(r, 'kept');
  x := public.mod_reports('done');
  if not exists (select 1 from jsonb_array_elements(x) e where (e->>'id')::bigint = r and e->>'decided_by_name' = 'Justin') then
    raise exception 'Done should say Justin decided it, saw %', x;
  end if;

  -- Decided, so the normal rules are back: the owner can delete it.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000001', true);
  delete from public.posts where id = 5701;
  reset role;
  if exists (select 1 from public.posts where id = 5701) then raise exception 'kept, but its owner still cannot delete it'; end if;
  set role app;
  -- And a comment nobody has reported is the owner's to delete as always.
  reset role;
  insert into public.posts (id, group_id, user_id, metric, amount, video_path, day) overriding system value values
    (5702, 56, '56000000-0000-0000-0000-000000000003', 'pushups', 10, '56/m/72.mp4', current_date);
  set role app;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000003', true);
  insert into public.comments (post_id, user_id, body) values (5702, auth.uid(), 'nobody minds this one');
  delete from public.comments where body = 'nobody minds this one';
  reset role;
  if exists (select 1 from public.comments where body = 'nobody minds this one') then raise exception 'an ordinary comment could not be deleted'; end if;
end $$;
reset role;
\echo PASS: moderation follow-ups

-- ---- v58: a report outlives what it is about.
-- Nothing ties a report to the thing it is about, so nothing can take it away with it.
do $$
begin
  if exists (select 1 from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
              where c.conrelid = 'public.reports'::regclass and c.contype = 'f'
                and a.attname not in ('by_user', 'decided_by')) then
    raise exception 'a foreign key on reports could delete it along with what it is about';
  end if;
end $$;

reset role;
insert into auth.users (id) values ('58000000-0000-0000-0000-000000000001'), ('58000000-0000-0000-0000-000000000002'), ('58000000-0000-0000-0000-000000000003');
insert into public.profiles (id, username, display_name) values
  ('58000000-0000-0000-0000-000000000001', 'g_poster', 'Gil'),      -- posts, then deletes the post
  ('58000000-0000-0000-0000-000000000002', 'g_commenter', 'Cam'),   -- whose comment is reported
  ('58000000-0000-0000-0000-000000000003', 'g_reporter', 'Rex');
insert into public.groups (id, name, quotas) overriding system value values (58, 'Gone Crew', '[{"metric":"pushups","target":10}]');
insert into public.group_members (group_id, user_id) values (58, '58000000-0000-0000-0000-000000000001'),
  (58, '58000000-0000-0000-0000-000000000002'), (58, '58000000-0000-0000-0000-000000000003');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, video_store, day, caption) overriding system value values
  (5801, 58, '58000000-0000-0000-0000-000000000001', 'pushups', 10, '58/g/1.mp4', 'r2', current_date, 'the real caption'),
  (5802, 58, '58000000-0000-0000-0000-000000000001', 'pushups', 10, '58/g/2.mp4', 'r2', current_date, 'another one');
insert into public.comments (id, post_id, user_id, body) overriding system value values
  (5801, 5801, '58000000-0000-0000-0000-000000000002', 'the words that were reported'),
  (5802, 5802, '58000000-0000-0000-0000-000000000002', 'and these, on the other post');
set role app;

do $$
declare rc bigint; rp bigint; rk bigint; x jsonb; card jsonb; n int;
begin
  perform set_config('test.uid', '58000000-0000-0000-0000-000000000003', true);
  -- The reporter's app says one thing was on screen; the report keeps what was really there.
  insert into public.reports (user_id, what, thing_id, group_id, reason, body) values
    ('58000000-0000-0000-0000-000000000002', 'comment', 5801, null, 'harassment', 'something else entirely');
  rc := currval(pg_get_serial_sequence('public.reports', 'id'));
  insert into public.reports (user_id, what, thing_id, group_id, reason, body, media_path) values
    ('58000000-0000-0000-0000-000000000001', 'post', 5802, 58, 'spam', 'not the caption', 'not/the/file.mp4');
  rp := currval(pg_get_serial_sequence('public.reports', 'id'));
  insert into public.reports (user_id, what, thing_id, group_id, reason) values
    ('58000000-0000-0000-0000-000000000002', 'comment', 5802, 58, 'spam');
  rk := currval(pg_get_serial_sequence('public.reports', 'id'));

  -- The poster deletes the post the reported comment is under. Their post is not under
  -- review, so that is theirs to do, and the comment goes with it.
  perform set_config('test.uid', '58000000-0000-0000-0000-000000000001', true);
  delete from public.posts where id = 5801;
  reset role;
  if exists (select 1 from public.posts where id = 5801) then raise exception 'the poster could not delete their own post'; end if;
  if exists (select 1 from public.comments where id = 5801) then raise exception 'the comment did not go with its post'; end if;
  -- The comment's report survives, still open, with the copy it saved.
  select count(*) into n from public.reports where id = rc and resolved_at is null;
  if n <> 1 then raise exception 'the comment''s report went with the comment'; end if;
  if (select body from public.reports where id = rc) <> 'the words that were reported' then
    raise exception 'the saved copy is not what was posted: %', (select body from public.reports where id = rc);
  end if;
  if (select group_id from public.reports where id = rc) <> 58 then raise exception 'the saved copy lost which group it was in'; end if;
  if (select media_path || '|' || media_store from public.reports where id = rp) <> '58/g/2.mp4|r2'
     or (select body from public.reports where id = rp) <> 'another one' then
    raise exception 'a post''s report should keep its real caption and file, saw %', (select row(body, media_path, media_store) from public.reports where id = rp);
  end if;
  set role app;

  -- It shows on Reports as the saved copy, marked as gone.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.mod_reports('open');
  select e into card from jsonb_array_elements(x) e where (e->>'id')::bigint = rc;
  if card is null then raise exception 'the report on a deleted comment is not on Reports'; end if;
  if not (card->>'gone')::boolean or card->>'caption' <> 'the words that were reported' or card->>'poster_name' <> 'Cam'
     or card->>'group_name' <> 'Gone Crew' or card->>'posted_at' is null then
    raise exception 'the card for a deleted comment is wrong: %', card;
  end if;

  -- Taking it down still strikes whoever wrote it, with nothing left to remove.
  x := public.moderate_report(rc, 'removed', 'abusive', 'Your comment was abusive, which is not allowed on Quota.', false);
  if (x->>'strike_no')::int <> 1 or x->>'poster_id' <> '58000000-0000-0000-0000-000000000002'
     or jsonb_array_length(x->'reporters') <> 1 or x->>'group_name' <> 'Gone Crew' then
    raise exception 'taking down a deleted comment should strike its writer and thank the reporter: %', x;
  end if;
  if public.active_strikes('58000000-0000-0000-0000-000000000002') <> 1 then raise exception 'no strike recorded'; end if;
  if (select resolution from public.reports where id = rc) <> 'removed' then raise exception 'not closed as removed'; end if;

  -- Keeping one up just closes it.
  perform set_config('test.uid', '58000000-0000-0000-0000-000000000001', true);
  reset role;
  delete from public.posts where id = 5802;   -- by hand: a post under review is not its owner's to delete
  set role app;
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.moderate_report(rk, 'kept');
  if (x->>'strike_no') is not null or (select resolution from public.reports where id = rk) <> 'kept' then
    raise exception 'keeping up a deleted comment should just close it: %', x;
  end if;
  if public.active_strikes('58000000-0000-0000-0000-000000000002') <> 1 then raise exception 'keeping it up added a strike'; end if;
end $$;
reset role;
\echo PASS: a report outlives what it is about

-- ---- v59: a report outlives its reporter.
do $$
begin
  if (select confdeltype from pg_constraint where conname = 'reports_by_user_fkey') <> 'n' then
    raise exception 'deleting a reporter''s account would delete their reports (by_user is not ON DELETE SET NULL)';
  end if;
  if exists (select 1 from pg_constraint c where c.confrelid = 'public.profiles'::regclass and c.conrelid = 'public.reports'::regclass
              and c.confdeltype = 'c') then
    raise exception 'a key on reports still cascades from an account';
  end if;
end $$;

reset role;
insert into auth.users (id) values ('59000000-0000-0000-0000-000000000001'), ('59000000-0000-0000-0000-000000000002'),
  ('59000000-0000-0000-0000-000000000003'), ('59000000-0000-0000-0000-000000000004');
insert into public.profiles (id, username, display_name) values
  ('59000000-0000-0000-0000-000000000001', 'v_poster', 'Val'),
  ('59000000-0000-0000-0000-000000000002', 'v_leaver', 'Lee'),     -- reports, then deletes their account
  ('59000000-0000-0000-0000-000000000003', 'v_leaver2', 'Lou'),    -- the same, for the take-down
  ('59000000-0000-0000-0000-000000000004', 'v_stays', 'Sty');      -- reports, and keeps their account
insert into public.groups (id, name, quotas) overriding system value values (59, 'Leavers', '[{"metric":"pushups","target":10}]');
insert into public.group_members (group_id, user_id) values (59, '59000000-0000-0000-0000-000000000001'),
  (59, '59000000-0000-0000-0000-000000000002'), (59, '59000000-0000-0000-0000-000000000003'), (59, '59000000-0000-0000-0000-000000000004');
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day, caption) overriding system value values
  (5901, 59, '59000000-0000-0000-0000-000000000001', 'pushups', 10, '59/v/1.mp4', current_date, 'first'),
  (5902, 59, '59000000-0000-0000-0000-000000000001', 'pushups', 10, '59/v/2.mp4', current_date, 'second');
set role app;

do $$
declare r1 bigint; r2 bigint; r3 bigint; x jsonb; card jsonb; n int;
begin
  perform set_config('test.uid', '59000000-0000-0000-0000-000000000002', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('59000000-0000-0000-0000-000000000001', 'post', 5901, 59, 'spam');
  r1 := currval(pg_get_serial_sequence('public.reports', 'id'));
  perform set_config('test.uid', '59000000-0000-0000-0000-000000000003', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('59000000-0000-0000-0000-000000000001', 'post', 5902, 59, 'hate');
  r2 := currval(pg_get_serial_sequence('public.reports', 'id'));
  -- A second reporter on the same post, who keeps their account and should still be thanked.
  perform set_config('test.uid', '59000000-0000-0000-0000-000000000004', true);
  insert into public.reports (user_id, what, thing_id, group_id, reason) values ('59000000-0000-0000-0000-000000000001', 'post', 5902, 59, 'hate');
  r3 := currval(pg_get_serial_sequence('public.reports', 'id'));

  -- Both of the first two reporters delete their accounts.
  reset role;
  delete from auth.users where id in ('59000000-0000-0000-0000-000000000002', '59000000-0000-0000-0000-000000000003');
  if exists (select 1 from public.profiles where id in ('59000000-0000-0000-0000-000000000002', '59000000-0000-0000-0000-000000000003')) then
    raise exception 'the accounts were not deleted';
  end if;
  select count(*) into n from public.reports where id in (r1, r2) and resolved_at is null and by_user is null;
  if n <> 2 then raise exception 'reports went with their reporter''s account (% of 2 left open)', n; end if;
  if (select hidden_at from public.posts where id = 5901) is null then raise exception 'the post came back out of hiding on its own'; end if;
  set role app;

  -- The card is still there, with no reporter's name to show.
  perform set_config('test.uid', '56000000-0000-0000-0000-000000000004', true);
  x := public.mod_reports('open');
  select e into card from jsonb_array_elements(x) e where (e->>'id')::bigint = r1;
  if card is null then raise exception 'the report of a deleted account is not on Reports'; end if;
  if card->'reporters'->0->>'username' is not null or card->>'poster_name' <> 'Val' or card->>'group_name' <> 'Leavers' then
    raise exception 'the card should have no reporter and everything else: %', card;
  end if;

  -- Keep it up: closes it, puts the post back, thanks nobody.
  x := public.moderate_report(r1, 'kept');
  if jsonb_array_length(x->'reporters') <> 0 then raise exception 'keeping it up tried to thank a deleted account: %', x; end if;
  if (select resolution from public.reports where id = r1) <> 'kept' then raise exception 'not closed as kept'; end if;
  reset role;
  if (select hidden_at from public.posts where id = 5901) is not null then raise exception 'kept, but the post is still hidden'; end if;
  set role app;

  -- Take it down: strikes the poster, closes both reports on it, thanks only the reporter who is still here.
  x := public.moderate_report(r2, 'removed', 'x', 'X.', false);
  if (x->>'strike_no')::int <> 1 or x->'reporters' <> to_jsonb(array['59000000-0000-0000-0000-000000000004'::uuid]) then
    raise exception 'taking it down should strike the poster and thank only the reporter who is still here: %', x;
  end if;
  if exists (select 1 from public.reports where id in (r2, r3) and resolution is distinct from 'removed') then raise exception 'not every report on it closed'; end if;
  if public.active_strikes('59000000-0000-0000-0000-000000000001') <> 1 then raise exception 'no strike recorded'; end if;

  -- And a live account still has the ten-a-day limit, counted as before.
  perform set_config('test.uid', '59000000-0000-0000-0000-000000000004', true);
  for n in 1..9 loop
    insert into public.reports (user_id, what, reason) values ('59000000-0000-0000-0000-000000000001', 'user', 'spam');
  end loop;
  begin
    insert into public.reports (user_id, what, reason) values ('59000000-0000-0000-0000-000000000001', 'user', 'spam');
    raise exception 'an eleventh report went through';
  exception when sqlstate 'P0001' then
    if sqlerrm not like 'You''ve sent a lot of reports today%' then raise; end if;
  end;
end $$;
reset role;
\echo PASS: a report outlives its reporter

-- ---- v60: how often. Five schedules, the old "certain days" groups moved onto the second,
-- and the reminders asking whether today needs anything rather than assuming every day does.
reset role;
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'groups'
                  and column_name = 'schedule' and is_nullable = 'NO' and column_default like '%daily%') then
    raise exception 'groups.schedule should be there, required, and every day by default';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'groups'
                  and column_name = 'per_week' and is_nullable = 'YES') then
    raise exception 'groups.per_week should be there, and empty unless the group is a week';
  end if;
end $$;

-- Two groups the way they sit in the live project before v60 has been run there: no
-- schedule of their own yet, so they have the column's default, and one of them has only
-- weekdays set. Running the block again is what the live project will do, and twice is
-- what "safe to run twice" means.
insert into auth.users (id) values ('60000000-0000-0000-0000-000000000001'), ('60000000-0000-0000-0000-000000000002'),
  ('60000000-0000-0000-0000-000000000003');
insert into public.profiles (id, username, created_at) values
  ('60000000-0000-0000-0000-000000000001', 'v60_week', '2026-01-01'),
  ('60000000-0000-0000-0000-000000000002', 'v60_month', '2026-01-01'),
  ('60000000-0000-0000-0000-000000000003', 'v60_day', '2026-01-01');
insert into public.groups (id, name, quotas, active_days) overriding system value values
  (6001, 'Old weekdays', '[{"metric":"pushups","target":10}]', '{1,2,3,4,5}'),
  (6002, 'Old every day', '[{"metric":"pushups","target":10}]', '{0,1,2,3,4,5,6}');
\i :v60
do $$
begin
  if (select schedule from public.groups where id = 6001) <> 'days' then raise exception 'a group with only weekdays set should have moved to set days'; end if;
  if (select schedule from public.groups where id = 6002) <> 'daily' then raise exception 'a group with all seven days should have stayed every day'; end if;
  if (select array_length(active_days, 1) from public.groups where id = 6001) <> 5 then raise exception 'moving it lost its days'; end if;

  begin update public.groups set schedule = 'weekly' where id = 6002; raise exception 'a week with no number of days went in';
  exception when check_violation then null; end;
  begin update public.groups set schedule = 'weekly', per_week = 7 where id = 6002; raise exception 'seven days a week is every day, not a week';
  exception when check_violation then null; end;
  begin update public.groups set schedule = 'fortnightly' where id = 6002; raise exception 'a schedule that is not one went in';
  exception when check_violation then null; end;
  update public.groups set schedule = 'weekly', per_week = 3 where id = 6002;
end $$;
-- A second run leaves a group that has since been set to a week alone, and moves nothing else.
\i :v60
do $$
begin
  if (select schedule from public.groups where id = 6002) <> 'weekly' then raise exception 'running v60 again undid a week'; end if;
  if (select schedule from public.groups where id = 6001) <> 'days' then raise exception 'running v60 again moved set days'; end if;
end $$;

-- The stretches, over the ends of a month and a year, and February in a leap year.
do $$
begin
  if public.period_start('weekly', '2026-11-01') <> '2026-10-26' or public.period_end('weekly', '2026-10-26') <> '2026-11-01'
     or public.period_start('weekly', '2026-11-02') <> '2026-11-02' then
    raise exception 'a week should run Monday to Sunday';
  end if;
  if public.period_end('monthly', '2024-02-10') <> '2024-02-29' or public.period_start('monthly', '2026-11-30') <> '2026-11-01' then
    raise exception 'a month should run from its 1st to its own last day';
  end if;
  if public.period_end('yearly', '2026-01-01') <> '2026-12-31' or public.period_start('yearly', '2025-12-31') <> '2025-01-01' then
    raise exception 'a year should run from January to December';
  end if;
  if public.period_start('daily', '2026-11-05') <> '2026-11-05' or public.period_end('days', '2026-11-05') <> '2026-11-05' then
    raise exception 'a day is its own stretch';
  end if;
end $$;

-- Who is owed a nag, on fixed days.
--   6002 (weekly, 3 days): the week of Mon 16 November. Monday and Tuesday done, Friday short.
--   6003 (monthly, 10 lb): 2 + 3 + 4 by the 27th.
--   6004 (yearly, 3 books): one book.
--   6001 (set days, weekdays).
insert into public.groups (id, name, quotas, schedule) overriding system value values
  (6003, 'Monthly', '[{"metric":"lb","target":10}]', 'monthly'),
  (6004, 'Yearly', '[{"metric":"books","target":3}]', 'yearly');
insert into public.group_members (group_id, user_id) values
  (6002, '60000000-0000-0000-0000-000000000001'), (6003, '60000000-0000-0000-0000-000000000002'),
  (6004, '60000000-0000-0000-0000-000000000002'), (6001, '60000000-0000-0000-0000-000000000003');
insert into public.posts (group_id, user_id, metric, amount, video_path, day) values
  (6002, '60000000-0000-0000-0000-000000000001', 'pushups', 10, '6002/a/1.mp4', '2026-11-16'),
  (6002, '60000000-0000-0000-0000-000000000001', 'pushups', 10, '6002/a/2.mp4', '2026-11-17'),
  (6002, '60000000-0000-0000-0000-000000000001', 'pushups', 5, '6002/a/3.mp4', '2026-11-20'),
  (6003, '60000000-0000-0000-0000-000000000002', 'lb', 2, '6003/b/1.mp4', '2026-11-03'),
  (6003, '60000000-0000-0000-0000-000000000002', 'lb', 3, '6003/b/2.mp4', '2026-11-10'),
  (6003, '60000000-0000-0000-0000-000000000002', 'lb', 4, '6003/b/3.mp4', '2026-11-27'),
  (6004, '60000000-0000-0000-0000-000000000002', 'books', 1, '6004/b/1.mp4', '2026-03-01');

do $$
declare wk uuid := '60000000-0000-0000-0000-000000000001'; mo uuid := '60000000-0000-0000-0000-000000000002';
        dy uuid := '60000000-0000-0000-0000-000000000003'; n int; r record; at timestamptz;
begin
  -- A week with days to spare needs nothing. Thursday, two of three in: four days left for one.
  if public.week_hits_before(6002, wk, '2026-11-19') <> 2 then raise exception 'two days of the week were done before Thursday'; end if;
  if public.goal_due(6002, wk, '2026-11-19') then raise exception 'a week with four days left for one was due on Thursday'; end if;
  -- A short day is not one of the three: on Sunday one is still needed, and Sunday is the last day.
  if public.week_hits_before(6002, wk, '2026-11-22') <> 2 then raise exception 'a short Friday counted as one of the days'; end if;
  if not public.goal_due(6002, wk, '2026-11-22') then raise exception 'the last day a week could still be saved on was not due'; end if;
  select count(*) into n from public.quota_owed(6002, wk, '2026-11-22') o where o.metric = 'pushups' and o.owed = 10 and o.nag = 'day';
  if n <> 1 then raise exception 'on that Sunday the whole day''s quota is owed'; end if;
  -- Nothing for the week after a week that counted.
  if public.goal_due(6002, wk, '2026-11-18') then raise exception 'Wednesday, two in and five days left, was due'; end if;

  -- A month is never nagged mid-way, only in its last three days, and only for what is short.
  select count(*) into n from public.quota_owed(6003, mo, '2026-11-20');
  if n <> 0 then raise exception 'a month was chased on the 20th'; end if;
  select o.owed, o.nag into r from public.quota_owed(6003, mo, '2026-11-28') o;
  if r.owed is distinct from 1 or r.nag is distinct from 'period' then raise exception 'on the 28th, 9 of 10 lb should be 1 lb owed for the month, got %', r; end if;
  if public.goal_due(6003, mo, '2026-11-30') then raise exception 'a month is never a day''s goal'; end if;
  select count(*) into n from public.quota_owed(6004, mo, '2026-12-28');
  if n <> 0 then raise exception 'a year was chased before its last three days'; end if;
  select o.owed into r from public.quota_owed(6004, mo, '2026-12-30') o;
  if r.owed is distinct from 2 then raise exception 'on 30 December, 1 of 3 books should be 2 owed'; end if;

  -- Set days: nothing on a Saturday, the day's quota on a Monday.
  if public.goal_due(6001, dy, '2026-11-21') then raise exception 'a set-days group was due on a day it rests'; end if;
  select count(*) into n from public.quota_owed(6001, dy, '2026-11-23') o where o.owed = 10 and o.nag = 'day';
  if n <> 1 then raise exception 'a set-days group owed nothing on a day it expects'; end if;

  -- And the evening's decision, at fixed moments. Everyone here is on UTC, and each check
  -- stands on that person's own slot hour (or last-call hour) for that day.
  -- The month: its slot hour on the 28th is one 'period' message, and nothing else.
  at := ('2026-11-28'::timestamp + make_interval(hours => public.slot_hour(mo, '2026-11-28'))) at time zone 'UTC';
  select x.kind, x.line, x.unit, x.days_left, x.group_name into r from public.notices_due_now(at) x where x.user_id = mo;
  if r.kind is distinct from 'period' or r.line is distinct from '1 lb' or r.unit is distinct from 'month'
     or r.days_left is distinct from 3 or r.group_name is distinct from 'Monthly' then
    raise exception 'the month''s last-three-days reminder should say 1 lb, 3 days left this month, in Monthly; got %', r;
  end if;
  if (select count(*) from public.day_reminders where user_id = mo and day = '2026-11-28') <> 1 then
    raise exception 'the month''s reminder should be the only thing that went out that day';
  end if;
  -- (asked again, it has been claimed)
  select count(*) into n from public.notices_due_now(at) x where x.user_id = mo;
  if n <> 0 then raise exception 'the month''s reminder went out twice'; end if;
  -- The next day, still short, it is not said again: once a stretch.
  at := ('2026-11-29'::timestamp + make_interval(hours => public.slot_hour(mo, '2026-11-29'))) at time zone 'UTC';
  select count(*) into n from public.notices_due_now(at) x where x.user_id = mo;
  if n <> 0 then raise exception 'the month was chased again the next day'; end if;
  -- Mid-month nothing at all, not the window and not "lapsed", though nothing went in for days.
  at := ('2026-11-20'::timestamp + make_interval(hours => public.slot_hour(mo, '2026-11-20'))) at time zone 'UTC';
  select count(*) into n from public.notices_due_now(at) x where x.user_id = mo;
  if n <> 0 then raise exception 'a month mid-way was nagged'; end if;

  -- The week: Thursday's window says nothing; Sunday's opens, and Sunday's last call names what is left.
  at := ('2026-11-19'::timestamp + make_interval(hours => public.slot_hour(wk, '2026-11-19'))) at time zone 'UTC';
  select count(*) into n from public.notices_due_now(at) x where x.user_id = wk;
  if n <> 0 then raise exception 'a week with days to spare was nagged on Thursday'; end if;
  at := ('2026-11-22'::timestamp + make_interval(hours => public.slot_hour(wk, '2026-11-22'))) at time zone 'UTC';
  select x.kind into r from public.notices_due_now(at) x where x.user_id = wk;
  if r.kind is distinct from 'open' then raise exception 'the last day a week could be saved on opened nothing, got %', r; end if;
  at := ('2026-11-22'::timestamp + make_interval(hours => public.lastcall_hour(public.slot_hour(wk, '2026-11-22')))) at time zone 'UTC';
  select x.kind, x.line into r from public.notices_due_now(at) x where x.user_id = wk;
  if r.kind is distinct from 'lastcall' or r.line is distinct from '10 pushups' then raise exception 'that Sunday''s last call should say 10 pushups, got %', r; end if;

  -- Set days: the window opens on a Monday and stays shut on a Saturday.
  at := ('2026-11-21'::timestamp + make_interval(hours => public.slot_hour(dy, '2026-11-21'))) at time zone 'UTC';
  select count(*) into n from public.notices_due_now(at) x where x.user_id = dy;
  if n <> 0 then raise exception 'a set-days group nagged on its day off'; end if;
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (6001, dy, 'pushups', 1, '6001/d/1.mp4', '2026-11-22');
  at := ('2026-11-23'::timestamp + make_interval(hours => public.slot_hour(dy, '2026-11-23'))) at time zone 'UTC';
  select x.kind into r from public.notices_due_now(at) x where x.user_id = dy;
  if r.kind is distinct from 'open' then raise exception 'a set-days group said nothing on a day it expects, got %', r; end if;
end $$;

-- The invite page knows what kind of goal it is inviting somebody to.
do $$
declare r record;
begin
  update public.groups set join_code = 'v60code00001' where id = 6003;
  select * into r from public.code_group('v60code00001');
  if r.schedule is distinct from 'monthly' then raise exception 'the invite page should know a month is a month, got %', r; end if;
end $$;
\echo PASS: how often

-- ---- v61: a post of 0. Twice, as a live project might run it, and still exactly one rule
-- about amounts on posts: 0 and up.
reset role;
\i :v61
\i :v61
do $$
declare n int; d text;
begin
  select count(*), min(pg_get_constraintdef(oid)) into n, d from pg_constraint
   where conrelid = 'public.posts'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ '\mamount\M';
  if n <> 1 or d !~ 'amount >= (0|\(0\)::numeric)' then raise exception 'posts should have one check on amount, amount >= 0; got % (%)', n, d; end if;
end $$;

-- A daily group and two people who joined long ago, for the one rule that asks only whether
-- somebody posted at all: one posted 0 yesterday, the other nothing for days.
insert into auth.users (id) values ('61000000-0000-0000-0000-000000000001'), ('61000000-0000-0000-0000-000000000002');
insert into public.profiles (id, username, created_at) values
  ('61000000-0000-0000-0000-000000000001', 'v61_zero', '2026-01-01'),
  ('61000000-0000-0000-0000-000000000002', 'v61_none', '2026-01-01');
insert into public.groups (id, name, quotas, schedule) overriding system value values
  (6101, 'Zero', '[{"metric":"miles","target":5}]', 'daily');
insert into public.group_members (group_id, user_id) values
  (6101, '61000000-0000-0000-0000-000000000001'), (6101, '61000000-0000-0000-0000-000000000002');

-- From the poster's own seat, the way the app sends it: through row level security, as a
-- member, with nothing but the row.
set role app;
do $$
declare mo uuid := '60000000-0000-0000-0000-000000000002'; wk uuid := '60000000-0000-0000-0000-000000000001';
        zr uuid := '61000000-0000-0000-0000-000000000001';
begin
  perform set_config('test.uid', mo::text, true);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day, caption)
    values (6003, mo, 'lb', 0, '6003/' || mo || '/zero.mp4', '2026-11-28', 'nothing came off this week');
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (6004, mo, 'books', 0, '6004/' || mo || '/zero.mp4', '2026-12-30');
  -- Below 0 is still nonsense, and no amount at all is still no post.
  begin
    insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (6003, mo, 'lb', -1, '6003/x/neg.mp4', '2026-11-28');
    raise exception 'a negative amount went in';
  exception when check_violation then null; end;
  begin
    insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (6003, mo, 'lb', null, '6003/x/none.mp4', '2026-11-28');
    raise exception 'a post with no amount went in';
  exception when not_null_violation then null; end;

  perform set_config('test.uid', wk::text, true);
  -- A 0 on a day with nothing else (Saturday), and a 0 on a day already met (Monday, 10 of 10).
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values
    (6002, wk, 'pushups', 0, '6002/' || wk || '/z1.mp4', '2026-11-21'),
    (6002, wk, 'pushups', 0, '6002/' || wk || '/z2.mp4', '2026-11-16');

  perform set_config('test.uid', zr::text, true);
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (6101, zr, 'miles', 0, '6101/' || zr || '/z.mp4', '2026-12-06');
end $$;
reset role;

do $$
declare mo uuid := '60000000-0000-0000-0000-000000000002'; wk uuid := '60000000-0000-0000-0000-000000000001';
        zr uuid := '61000000-0000-0000-0000-000000000001'; nn uuid := '61000000-0000-0000-0000-000000000002';
        n int; r record; at timestamptz;
begin
  -- It saved, as 0 and with its caption, not as nothing.
  select amount, caption into r from public.posts where group_id = 6003 and day = '2026-11-28';
  if r.amount is distinct from 0 or r.caption is distinct from 'nothing came off this week' then raise exception 'the 0 post did not save as 0, got %', r; end if;

  -- 0 adds nothing to a month's total or a year's, and what is owed is what it was (v60 tests: 9 of 10 lb, 1 of 3 books).
  if public.done_between(6003, mo, 'lb', '2026-11-01', '2026-11-30') <> 9 then raise exception 'a 0 post changed the month''s total'; end if;
  select o.owed, o.nag into r from public.quota_owed(6003, mo, '2026-11-28') o;
  if r.owed is distinct from 1 or r.nag is distinct from 'period' then raise exception 'after a 0 post 1 lb is still owed for the month, got %', r; end if;
  if public.done_between(6004, mo, 'books', '2026-01-01', '2026-12-31') <> 1 then raise exception 'a 0 post changed the year''s total'; end if;
  select o.owed into r from public.quota_owed(6004, mo, '2026-12-30') o;
  if r.owed is distinct from 2 then raise exception 'after a 0 post 2 books are still owed for the year, got %', r; end if;

  -- A day that needs 10 is not met by 0, and a day that was met stays met: still two of the
  -- week's days by Sunday, and Sunday still owes the whole 10.
  if public.week_hits_before(6002, wk, '2026-11-22') <> 2 then raise exception 'a 0 post changed which days of the week counted'; end if;
  select o.owed into r from public.quota_owed(6002, wk, '2026-11-22') o where o.metric = 'pushups';
  if r.owed is distinct from 10 then raise exception 'after a 0 post Sunday still owes 10, got %', r; end if;

  -- Posting at all is what keeps somebody from being "lapsed", and a 0 post is posting. The
  -- one who posted nothing for days gets the lapsed message; the one who posted 0 yesterday
  -- gets the ordinary window, and last call still names the whole day's quota as short.
  at := ('2026-12-07'::timestamp + make_interval(hours => public.slot_hour(zr, '2026-12-07'))) at time zone 'UTC';
  select x.kind into r from public.notices_due_now(at) x where x.user_id = zr;
  if r.kind is distinct from 'open' then raise exception 'somebody who posted 0 yesterday should get the window, not %', r; end if;
  at := ('2026-12-07'::timestamp + make_interval(hours => public.slot_hour(nn, '2026-12-07'))) at time zone 'UTC';
  select x.kind into r from public.notices_due_now(at) x where x.user_id = nn;
  if r.kind is distinct from 'lapsed' then raise exception 'somebody who posted nothing for days should be lapsed, got %', r; end if;
  at := ('2026-12-07'::timestamp + make_interval(hours => public.lastcall_hour(public.slot_hour(zr, '2026-12-07')))) at time zone 'UTC';
  select x.kind, x.line into r from public.notices_due_now(at) x where x.user_id = zr;
  if r.kind is distinct from 'lastcall' or r.line is distinct from '5 miles' then raise exception 'last call should still say 5 miles, got %', r; end if;
end $$;
\echo PASS: a post of 0

-- ---- v62: a badge at 10 days. Badges earned under the old list go in first, as a live project
-- has them; then the block twice, as a live project might run it.
reset role;
-- The table as v21 made it, on a database that has run every block: put the old check back.
do $$
declare c text;
begin
  for c in select conname from pg_constraint where conrelid = 'public.badges'::regclass and contype = 'c' loop
    execute format('alter table public.badges drop constraint %I', c);
  end loop;
end $$;
alter table public.badges add check (streak in (25, 50, 100, 150, 250, 365, 500, 1000));
insert into public.badges (user_id, streak) values
  ('61000000-0000-0000-0000-000000000001', 25), ('61000000-0000-0000-0000-000000000001', 1000);
do $$
begin
  insert into public.badges (user_id, streak) values ('61000000-0000-0000-0000-000000000002', 10);
  raise exception 'before v62 a 10 should be refused, the way the app expects';
exception when check_violation then null; end $$;
\i :v62
\i :v62
do $$
declare n int; d text;
begin
  select count(*), min(pg_get_constraintdef(oid)) into n, d from pg_constraint
   where conrelid = 'public.badges'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ '\mstreak\M';
  if n <> 1 or d !~ '\m10\M' then raise exception 'badges should have one check on streak, taking 10; got % (%)', n, d; end if;
  -- Nothing earned before is gone.
  select count(*) into n from public.badges where user_id = '61000000-0000-0000-0000-000000000001' and streak in (25, 1000);
  if n <> 2 then raise exception 'running v62 took away a badge somebody had'; end if;
end $$;
-- A 10, claimed from your own seat the way the app claims it; still only the listed numbers.
set role app;
do $$
declare zr uuid := '61000000-0000-0000-0000-000000000002';
begin
  perform set_config('test.uid', zr::text, true);
  insert into public.badges (user_id, streak) values (zr, 10);
  begin
    insert into public.badges (user_id, streak) values (zr, 11);
    raise exception 'an 11 day badge went in';
  exception when check_violation then null; end;
  begin
    insert into public.badges (user_id, streak) values (zr, 10);
    raise exception 'a second 10 went in';
  exception when unique_violation then null; end;
end $$;
reset role;
\echo PASS: a badge at 10 days

-- ---- v63: how long since somebody last posted, handed to the lapsed notice. Twice, as a live
-- project might run it. The two people from v61: one whose last post was a 0 on 6 December,
-- and one who has never posted.
reset role;
\i :v63
\i :v63
do $$
declare zr uuid := '61000000-0000-0000-0000-000000000001'; nn uuid := '61000000-0000-0000-0000-000000000002';
        r record; at timestamptz;
begin
  -- Six days on, still the lapsed notice, and it knows it has been six.
  at := ('2026-12-12'::timestamp + make_interval(hours => public.slot_hour(zr, '2026-12-12'))) at time zone 'UTC';
  select x.kind, x.since_days into r from public.notices_due_now(at) x where x.user_id = zr;
  if r.kind is distinct from 'lapsed' or r.since_days is distinct from 6 then raise exception 'six days without a post should say 6, got %', r; end if;
  -- Ten days on, ten.
  at := ('2026-12-16'::timestamp + make_interval(hours => public.slot_hour(zr, '2026-12-16'))) at time zone 'UTC';
  select x.kind, x.since_days into r from public.notices_due_now(at) x where x.user_id = zr;
  if r.kind is distinct from 'lapsed' or r.since_days is distinct from 10 then raise exception 'ten days without a post should say 10, got %', r; end if;
  -- Still one a day: asked again the same hour, nothing more goes out, lapsed or window.
  if exists (select 1 from public.notices_due_now(at) x where x.user_id = zr) then raise exception 'a second notice went out the same day'; end if;
  -- Somebody who has never posted is still lapsed, with no number to give.
  at := ('2026-12-16'::timestamp + make_interval(hours => public.slot_hour(nn, '2026-12-16'))) at time zone 'UTC';
  select x.kind, x.since_days into r from public.notices_due_now(at) x where x.user_id = nn;
  if r.kind is distinct from 'lapsed' or r.since_days is not null then raise exception 'never posted should be lapsed with no number, got %', r; end if;
  -- And it is only for the lapsed one: last call carries no number.
  at := ('2026-12-17'::timestamp + make_interval(hours => public.lastcall_hour(public.slot_hour(zr, '2026-12-17')))) at time zone 'UTC';
  select x.kind, x.since_days into r from public.notices_due_now(at) x where x.user_id = zr;
  if r.kind is not null and r.since_days is not null then raise exception 'only a lapsed notice carries since_days, got %', r; end if;
end $$;
\echo PASS: how long since the last post

-- ---- v64: the month's awards, told. Twice, as a live project might run it, and then v63
-- again on top, which must leave both functions callable: v64 makes a function of its own
-- rather than a second notices_due_now() that would make every call to it ambiguous.
reset role;
\i :v64
\i :v64
\i :v63
insert into auth.users (id) values ('64000000-0000-0000-0000-00000000000a'), ('64000000-0000-0000-0000-00000000000b'),
  ('64000000-0000-0000-0000-00000000000c'), ('64000000-0000-0000-0000-00000000000d'), ('64000000-0000-0000-0000-00000000000e');
insert into public.profiles (id, username, display_name, created_at) values
  ('64000000-0000-0000-0000-00000000000a', 'v64_ana', 'Ana', '2026-01-01'),
  ('64000000-0000-0000-0000-00000000000b', 'v64_ben', 'Ben', '2026-01-01'),
  ('64000000-0000-0000-0000-00000000000c', 'v64_cal', 'Cal', '2026-01-01'),
  ('64000000-0000-0000-0000-00000000000d', 'v64_dee', 'Dee', '2026-01-01'),
  ('64000000-0000-0000-0000-00000000000e', 'v64_eve', 'Eve', '2026-01-01');
insert into public.groups (id, name, quotas, schedule) overriding system value values
  (6401, 'Awards', '[{"metric":"pushups","target":10},{"metric":"situps","target":10}]', 'daily'),
  (6402, 'Solo', '[{"metric":"pushups","target":10}]', 'daily');
insert into public.group_members (group_id, user_id, joined_at) values
  (6401, '64000000-0000-0000-0000-00000000000a', '2026-09-01'), (6401, '64000000-0000-0000-0000-00000000000b', '2026-09-01'),
  (6401, '64000000-0000-0000-0000-00000000000c', '2026-09-01'), (6401, '64000000-0000-0000-0000-00000000000d', '2026-09-01'),
  (6401, '64000000-0000-0000-0000-00000000000e', '2026-10-31 12:00'),
  (6402, '64000000-0000-0000-0000-00000000000a', '2026-09-01');
-- October: Ben and Cal tie at 50 in one post; Cal's 90 was voided, a 200 was taken down, Ana's
-- 40 + 40 is a day of 80 but no one post of it, and situps are not the first quota.
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day, removed_at) overriding system value values
  (640001, 6401, '64000000-0000-0000-0000-00000000000a', 'pushups', 40, 'a1.mp4', '2026-10-05', null),
  (640002, 6401, '64000000-0000-0000-0000-00000000000a', 'pushups', 40, 'a2.mp4', '2026-10-05', null),
  (640003, 6401, '64000000-0000-0000-0000-00000000000b', 'pushups', 50, 'b1.mp4', '2026-10-10', null),
  (640004, 6401, '64000000-0000-0000-0000-00000000000c', 'pushups', 50, 'c1.mp4', '2026-10-12', null),
  (640005, 6401, '64000000-0000-0000-0000-00000000000c', 'pushups', 90, 'c2.mp4', '2026-10-13', null),
  (640006, 6401, '64000000-0000-0000-0000-00000000000d', 'pushups', 200, 'd1.mp4', '2026-10-14', now()),
  (640007, 6401, '64000000-0000-0000-0000-00000000000d', 'situps', 300, 'd2.mp4', '2026-10-15', null),
  (640008, 6402, '64000000-0000-0000-0000-00000000000a', 'pushups', 99, 's1.mp4', '2026-10-15', null),
  -- Small ones late in the month, so nobody here is lapsed on the mornings being asked about.
  (640011, 6401, '64000000-0000-0000-0000-00000000000a', 'pushups', 10, 'a3.mp4', '2026-10-28', null),
  (640012, 6401, '64000000-0000-0000-0000-00000000000b', 'pushups', 10, 'b3.mp4', '2026-10-28', null),
  (640013, 6401, '64000000-0000-0000-0000-00000000000c', 'pushups', 10, 'c3.mp4', '2026-10-28', null),
  (640014, 6401, '64000000-0000-0000-0000-00000000000d', 'pushups', 10, 'd3.mp4', '2026-10-28', null),
  (640015, 6401, '64000000-0000-0000-0000-00000000000a', 'pushups', 5, 'a4.mp4', '2026-10-31', null),
  (640016, 6401, '64000000-0000-0000-0000-00000000000c', 'pushups', 5, 'c4.mp4', '2026-10-31', null),
  (640017, 6401, '64000000-0000-0000-0000-00000000000e', 'pushups', 5, 'e4.mp4', '2026-10-31', null);
-- Raised the way the app raises one (the database fills in who and when), then decided.
do $$ begin perform set_config('test.uid', '64000000-0000-0000-0000-00000000000a', false); end $$;
insert into public.flags (post_id, reason) values (640005, 'not 90');
update public.flags set outcome = 'upheld', closed_at = now() where post_id = 640005;
do $$ begin perform set_config('test.uid', '', false); end $$;
do $$ begin
  if (select outcome from public.flags where post_id = 640005) is distinct from 'upheld' then raise exception 'the flag did not end upheld'; end if;
end $$;
-- Dee has blocked Ben.
insert into public.blocks (by_user, user_id) values ('64000000-0000-0000-0000-00000000000d', '64000000-0000-0000-0000-00000000000b');
do $$
declare a uuid := '64000000-0000-0000-0000-00000000000a'; b uuid := '64000000-0000-0000-0000-00000000000b';
        c uuid := '64000000-0000-0000-0000-00000000000c'; d uuid := '64000000-0000-0000-0000-00000000000d';
        e uuid := '64000000-0000-0000-0000-00000000000e';
        r record; n int; at timestamptz; hr int;
begin
  -- The leader: one post, the first quota, nothing voided or taken down, ties together.
  select string_agg(t.user_id::text, ',' order by t.user_id), max(t.amount), max(t.metric) into r from public.award_top(6401, '2026-10-01', '2026-10-31') t;
  if r.string_agg is distinct from (b::text || ',' || c::text) or r.max is distinct from 50 then raise exception 'award_top should be Ben and Cal at 50, got %', r; end if;

  -- With three days of October left (the 29th), everybody but the leaders hears who to beat.
  at := ('2026-10-29'::timestamp + make_interval(hours => public.slot_hour(a, '2026-10-29'))) at time zone 'UTC';
  select x.kind, x.award_leaders, x.award_amount, x.award_metric, x.group_name into r from public.day_notices_now(at) x where x.user_id = a;
  if r.kind is distinct from 'beat' or r.award_leaders is distinct from array['Ben', 'Cal'] or r.award_amount is distinct from 50
     or r.award_metric is distinct from 'pushups' or r.group_name is distinct from 'Awards' then
    raise exception 'Ana should be told to beat Ben and Cal''s 50 pushups, got %', r; end if;
  -- One a day: that was the window's place, so nothing else comes at that hour.
  select count(*) into n from public.day_notices_now(at) x where x.user_id = a;
  if n <> 0 then raise exception 'a second morning message went to Ana'; end if;
  -- A leader gets the ordinary window; somebody who blocked a leader is not sent their name.
  at := ('2026-10-29'::timestamp + make_interval(hours => public.slot_hour(b, '2026-10-29'))) at time zone 'UTC';
  select x.kind into r from public.day_notices_now(at) x where x.user_id = b;
  if r.kind is distinct from 'open' then raise exception 'Ben leads, so Ben gets the window, got %', r; end if;
  at := ('2026-10-29'::timestamp + make_interval(hours => public.slot_hour(d, '2026-10-29'))) at time zone 'UTC';
  select x.kind into r from public.day_notices_now(at) x where x.user_id = d;
  if r.kind is distinct from 'open' then raise exception 'Dee blocked Ben, so is not told to beat him, got %', r; end if;
  -- The day before is not three days out.
  at := ('2026-10-28'::timestamp + make_interval(hours => public.slot_hour(c, '2026-10-28'))) at time zone 'UTC';
  select x.kind into r from public.day_notices_now(at) x where x.user_id = c;
  if r.kind is distinct from 'open' then raise exception 'the 28th is an ordinary morning, got %', r; end if;

  -- The 1st: October's awards are in, in a group of two or more only, and for Eve too: she
  -- joined on the 31st, before it closed.
  at := ('2026-11-01'::timestamp + make_interval(hours => public.slot_hour(a, '2026-11-01'))) at time zone 'UTC';
  select x.kind, x.group_name, x.award_month, x.award_groups into r from public.day_notices_now(at) x where x.user_id = a;
  if r.kind is distinct from 'awards' or r.group_name is distinct from 'Awards' or r.award_month is distinct from '2026-10-01'
     or r.award_groups is distinct from 1 then raise exception 'Ana should hear October''s awards are in for Awards (not Solo), got %', r; end if;
  at := ('2026-11-01'::timestamp + make_interval(hours => public.slot_hour(e, '2026-11-01'))) at time zone 'UTC';
  select x.kind into r from public.day_notices_now(at) x where x.user_id = e;
  if r.kind is distinct from 'awards' then raise exception 'Eve was in before October closed, got %', r; end if;

  -- notices_due_now() is still v63's, and knows nothing of awards.
  at := ('2026-11-01'::timestamp + make_interval(hours => public.slot_hour(c, '2026-11-01'))) at time zone 'UTC';
  select x.kind into r from public.notices_due_now(at) x where x.user_id = c;
  if r.kind is distinct from 'open' then raise exception 'notices_due_now should still be the plain window, got %', r; end if;
  -- And what it claimed is claimed for both: the newer one does not send a second.
  select count(*) into n from public.day_notices_now(at) x where x.user_id = c and x.kind = 'open';
  if n <> 0 then raise exception 'the window went out twice'; end if;
end $$;
\echo PASS: the awards of the month, told

-- ---- v67: the lock screen card, louder by the stage and ended when a goal is done
-- Two people far apart: Kai in Kolkata (+5:30) and Lou in Los Angeles (-8:00), each with a
-- card for their own midnight on 10 December, and a daily group of 10 pushups each.
insert into auth.users (id) values ('67000000-0000-0000-0000-000000000001'), ('67000000-0000-0000-0000-000000000002'),
  ('67000000-0000-0000-0000-000000000003');
insert into public.profiles (id, username, tz) values ('67000000-0000-0000-0000-000000000001', 'lakai', 'Asia/Kolkata'),
  ('67000000-0000-0000-0000-000000000002', 'lalou', 'America/Los_Angeles'),
  ('67000000-0000-0000-0000-000000000003', 'lanosy', 'UTC');
insert into public.groups (id, name, quotas) overriding system value values (6701, 'Kai daily', '[{"metric":"pushups","target":10}]'),
  (6702, 'Lou daily', '[{"metric":"pushups","target":10}]');
insert into public.group_members (group_id, user_id) values (6701, '67000000-0000-0000-0000-000000000001'),
  (6702, '67000000-0000-0000-0000-000000000002');
insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day, tz, state, created_at) values
  ('card-kai', '67000000-0000-0000-0000-000000000001', 'aaaaaaaaaaaaaaaa1', '2026-12-11 00:00'::timestamp at time zone 'Asia/Kolkata',
   '2026-12-10', 'Asia/Kolkata', '{"streak":14,"unit":"day","left":"10 pushups","crew":""}', '2026-12-10 22:15'::timestamp at time zone 'Asia/Kolkata'),
  ('card-lou', '67000000-0000-0000-0000-000000000002', 'bbbbbbbbbbbbbbbb2', '2026-12-11 00:00'::timestamp at time zone 'America/Los_Angeles',
   '2026-12-10', 'America/Los_Angeles', '{"streak":3,"unit":"day","left":"10 pushups","crew":""}', '2026-12-10 22:15'::timestamp at time zone 'America/Los_Angeles');

do $$
declare kai timestamptz := '2026-12-11 00:00'::timestamp at time zone 'Asia/Kolkata';
        lou timestamptz := '2026-12-11 00:00'::timestamp at time zone 'America/Los_Angeles';
        n int; r record;
begin
  -- The stages, counted back from midnight, at and either side of every edge.
  if public.quota_stage(241) <> 0 or public.quota_stage(240) <> 1 or public.quota_stage(106) <> 1
     or public.quota_stage(105) <> 2 or public.quota_stage(61) <> 2 or public.quota_stage(60) <> 3
     or public.quota_stage(31) <> 3 or public.quota_stage(30) <> 4 or public.quota_stage(6) <> 4
     or public.quota_stage(5) <> 5 or public.quota_stage(0.1) <> 5 or public.quota_stage(0) <> 0 or public.quota_stage(-3) <> 0 then
    raise exception 'quota_stage should be 1 from 20:00, 2 from 22:15, 3 from 23:00, 4 from 23:30, 5 from 23:55';
  end if;

  -- 22:40 in Kolkata: stage 2, which the app already drew. Nothing to push, for either.
  select count(*) into n from public.live_activity_due(kai - interval '80 minutes');
  if n <> 0 then raise exception 'stage 2 is the app''s and was pushed again: % rows', n; end if;
  -- 23:10 in Kolkata is 09:40 in Los Angeles: Kai's card goes to 3, Lou's is not even up.
  select count(*) into n from public.live_activity_due(kai - interval '50 minutes') x where x.activity_id = 'card-lou';
  if n <> 0 then raise exception 'Lou''s card was pushed at Kai''s 11pm, the middle of Lou''s morning'; end if;
  select x.event, x.stage, x.state->>'streak' as streak into r from public.live_activity_due(kai - interval '49 minutes') x;
  if r is not null then raise exception 'the second run of 23:10 pushed again: %', r; end if;
  -- Claimed by the first of those two calls; make sure that call is what said stage 3.
  if (select stage_sent from public.live_activity_tokens where activity_id = 'card-kai') <> 3 then
    raise exception 'Kai''s card should be at stage 3 after 23:10 Kolkata';
  end if;
  -- 23:40 and 23:56: 4, then 5, each once, with what the card says carried along.
  select x.event, x.stage, x.state->>'streak' as streak into r from public.live_activity_due(kai - interval '20 minutes') x;
  if r.event is distinct from 'update' or r.stage is distinct from 4 or r.streak is distinct from '14' then
    raise exception 'at 23:40 Kai''s card should get stage 4 with its streak, got %', r;
  end if;
  select count(*) into n from public.live_activity_due(kai - interval '19 minutes');
  if n <> 0 then raise exception 'stage 4 went out twice'; end if;
  select x.stage into r from public.live_activity_due(kai - interval '4 minutes') x;
  if r.stage is distinct from 5 then raise exception 'at 23:56 Kai''s card should get stage 5, got %', r; end if;

  -- v71: a minute after Kai's midnight, with nothing done, the card is ended as missed: once.
  select x.activity_id, x.event, x.stage into r from public.live_activity_due(kai + interval '1 minute') x;
  if r.activity_id is distinct from 'card-kai' or r.event is distinct from 'missed' or r.stage is distinct from 0 then
    raise exception 'at 00:01 Kai''s undone card should be ended as missed, got %', r;
  end if;
  select count(*) into n from public.live_activity_due(kai + interval '2 minutes');
  if n <> 0 then raise exception 'a missed card was ended twice'; end if;
  -- Its row stays until that end has gone out, then goes ten minutes after midnight.
  if not exists (select 1 from public.live_activity_tokens where activity_id = 'card-kai' and ended_at is not null) then
    raise exception 'Kai''s card row went before its end was sent';
  end if;
  perform public.live_activity_due(kai + interval '11 minutes');
  if exists (select 1 from public.live_activity_tokens where activity_id = 'card-kai') then
    raise exception 'Kai''s card outlived the day';
  end if;

  -- Lou at 23:05 Los Angeles, with 10 pushups already in: the card ends rather than getting louder.
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (6702, '67000000-0000-0000-0000-000000000002', 'pushups', 10, '6702/l/1.mp4', '2026-12-10');
  select x.activity_id, x.event into r from public.live_activity_due(lou - interval '55 minutes') x;
  if r.activity_id is distinct from 'card-lou' or r.event is distinct from 'end' then
    raise exception 'Lou did the goal, so the card should end at the next look, got %', r;
  end if;
  select count(*) into n from public.live_activity_due(lou - interval '25 minutes') x where x.activity_id = 'card-lou';
  if n <> 0 then raise exception 'an ended card was pushed again'; end if;

  -- A short day is not a done one, and a post on another day is not today's.
  if public.goal_done('67000000-0000-0000-0000-000000000001', '2026-12-10') then raise exception 'Kai has done nothing'; end if;
  insert into public.posts (group_id, user_id, metric, amount, video_path, day)
    values (6701, '67000000-0000-0000-0000-000000000001', 'pushups', 10, '6701/k/1.mp4', '2026-12-09'),
           (6701, '67000000-0000-0000-0000-000000000001', 'pushups', 6, '6701/k/2.mp4', '2026-12-10');
  if public.goal_done('67000000-0000-0000-0000-000000000001', '2026-12-10') then raise exception '6 of 10 is not done, and yesterday''s 10 is not today''s'; end if;

end $$;

-- Your own cards and nobody else's; a card is for tonight; and a handful each at most.
set role authenticated;
do $$
-- `authenticated` has no usage on schema auth here, so auth.uid() is only called through the
-- policy (bound by oid); the rows name the user outright.
declare n int; me uuid := '67000000-0000-0000-0000-000000000003';
begin
  perform set_config('test.uid', me::text, true);
  insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day)
    values ('card-nosy', me, 'cccccccccccccccc3', now() + interval '1 hour', current_date);
  select count(*) into n from public.live_activity_tokens;
  if n <> 1 then raise exception 'somebody can see % cards, not just their own', n; end if;
  begin
    insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day)
      values ('card-forged', '67000000-0000-0000-0000-000000000001', 'dddddddddddddddd4', now() + interval '1 hour', current_date);
    raise exception 'a card was put in under somebody else''s name';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day)
      values ('card-far', me, 'eeeeeeeeeeeeeeee5', now() + interval '30 days', current_date);
    raise exception 'a card for a month away was let in';
  exception when check_violation then null;
  end;
  begin
    insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day)
      select 'card-' || i, me, 'ffffffffffffffff' || i, now() + interval '1 hour', current_date from generate_series(1, 10) i;
    raise exception 'eleven cards were let in for one person';
  exception when raise_exception then
    if sqlerrm <> 'too many countdown cards' then raise; end if;
  end;
  begin
    perform public.live_activity_due();
    raise exception 'a signed-in user can run the sender''s query';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
\echo PASS: the lock screen card, louder by the stage and ended when a goal is done

-- v69: a flag says how much of a post it is about, and an upheld one takes off that much.
-- Ana flags 20 of Ben's 60; Cal's 30 is flagged whole the old way; Dee's 25 is flagged for
-- more than it is, which is stored as the whole post. Run after the v64 test's v63 run, which
-- put done_between() back the way v63 had it.
reset role;
\i :v69
insert into public.posts (id, group_id, user_id, metric, amount, video_path, day, removed_at) overriding system value values
  (690001, 6401, '64000000-0000-0000-0000-00000000000b', 'pushups', 60, 'p1.mp4', '2026-11-20', null),
  (690002, 6401, '64000000-0000-0000-0000-00000000000c', 'pushups', 30, 'p2.mp4', '2026-11-20', null),
  (690003, 6401, '64000000-0000-0000-0000-00000000000d', 'pushups', 25, 'p3.mp4', '2026-11-20', null),
  (690004, 6401, '64000000-0000-0000-0000-00000000000d', 'pushups', 5, 'p4.mp4', '2026-11-20', null);
do $$ begin perform set_config('test.uid', '64000000-0000-0000-0000-00000000000a', false); end $$;
insert into public.flags (post_id, reason, amount) values (690001, 'only 40', 20);
insert into public.flags (post_id, reason) values (690002, 'not it');
insert into public.flags (post_id, reason, amount) values (690003, 'none of it', 99);
do $$ begin
  begin
    insert into public.flags (post_id, reason, amount) values (690004, 'zero', 0);
    raise exception 'a flag for 0 was let in';
  exception when check_violation then null;
  end;
end $$;
do $$ begin perform set_config('test.uid', '', false); end $$;
do $$
declare b uuid := '64000000-0000-0000-0000-00000000000b'; c uuid := '64000000-0000-0000-0000-00000000000c';
        d uuid := '64000000-0000-0000-0000-00000000000d';
begin
  if (select amount from public.flags where post_id = 690003) is not null then raise exception 'a flag bigger than the post should be stored as the whole post'; end if;
  if public.done_between(6401, b, 'pushups', '2026-11-20', '2026-11-20') <> 60 then raise exception 'an open flag takes nothing off'; end if;
  update public.flags set outcome = 'upheld', closed_at = now() where post_id in (690001, 690002, 690003);
  if public.done_between(6401, b, 'pushups', '2026-11-20', '2026-11-20') <> 40 then
    raise exception 'an upheld flag for 20 of 60 should leave 40, got %', public.done_between(6401, b, 'pushups', '2026-11-20', '2026-11-20'); end if;
  if public.done_between(6401, c, 'pushups', '2026-11-20', '2026-11-20') <> 0 then raise exception 'an old flag with no amount still takes the whole post'; end if;
  if public.done_between(6401, d, 'pushups', '2026-11-20', '2026-11-20') <> 5 then raise exception 'a whole-post flag takes that post and nothing else'; end if;
  -- Never below nothing, and never more than the post, whatever is asked of it.
  if public.post_counted(690001, 10) <> 0 or public.post_counted(690004, 5) <> 5 then raise exception 'post_counted went out of bounds'; end if;
  if (select max(t.amount) from public.award_top(6401, '2026-11-20', '2026-11-20') t) is distinct from 40 then
    raise exception 'most in one video should judge a cut post at what is left of it'; end if;
end $$;
\echo PASS: a flag takes off only what it says

-- ---- v71: the night one, around 9 PM, naming the streak. nt did 10 pushups every day of
-- November but the 4th (the month's pass covers it) up to the 11th, and nothing yet on the 12th.
-- nb missed the 2nd and the 4th: the second miss of a month ends a streak.
reset role;
insert into auth.users (id) values ('71000000-0000-0000-0000-000000000001'), ('71000000-0000-0000-0000-000000000002');
insert into public.profiles (id, username, tz) values ('71000000-0000-0000-0000-000000000001', 'v71_nt', 'UTC'),
  ('71000000-0000-0000-0000-000000000002', 'v71_nb', 'UTC');
insert into public.groups (id, name, quotas) overriding system value values (7101, 'Nights', '[{"metric":"pushups","target":10}]'),
  (7102, 'Nights two', '[{"metric":"pushups","target":10}]');
insert into public.group_members (group_id, user_id, joined_at) values
  (7101, '71000000-0000-0000-0000-000000000001', '2026-10-01'), (7102, '71000000-0000-0000-0000-000000000002', '2026-10-01');
insert into public.posts (group_id, user_id, metric, amount, video_path, day)
  select 7101, '71000000-0000-0000-0000-000000000001', 'pushups', 10, '7101/n/' || d::date || '.mp4', d::date
    from generate_series('2026-11-01'::date, '2026-11-11'::date, interval '1 day') d where d::date <> '2026-11-04';
insert into public.posts (group_id, user_id, metric, amount, video_path, day)
  select 7102, '71000000-0000-0000-0000-000000000002', 'pushups', 10, '7102/n/' || d::date || '.mp4', d::date
    from generate_series('2026-11-01'::date, '2026-11-06'::date, interval '1 day') d where d::date not in ('2026-11-02', '2026-11-04');
do $$
declare nt uuid := '71000000-0000-0000-0000-000000000001'; nb uuid := '71000000-0000-0000-0000-000000000002';
        at timestamptz; r record; n int; hs int[];
begin
  -- The hour: 20 or 21 only, both turning up, and the same all day.
  select array_agg(distinct public.night_hour(nt, d::date)) into hs from generate_series('2026-01-01'::date, '2026-03-01'::date, interval '1 day') d;
  if hs is distinct from array[20, 21] then raise exception 'the night hour should be 20 or 21 and both, got %', hs; end if;
  if public.night_hour(nt, '2026-11-12') <> public.night_hour(nt, '2026-11-12') then raise exception 'the night hour moved within a day'; end if;

  -- The streak: yesterday back, today still going; the month's first miss covered, a second not.
  if public.day_streak(nt, '2026-11-12') <> 11 then raise exception 'nt should be on 11, got %', public.day_streak(nt, '2026-11-12'); end if;
  if public.day_streak(nt, '2026-11-04') <> 3 then raise exception 'on the 4th, 3 before it, got %', public.day_streak(nt, '2026-11-04'); end if;
  if public.day_streak(nb, '2026-11-07') <> 2 then raise exception 'a second miss in a month ends it: nb should be on 2, got %', public.day_streak(nb, '2026-11-07'); end if;
  if public.day_streak(nb, '2026-10-31') <> 0 then raise exception 'nothing before the first post is a streak of 0'; end if;
  -- A day that is done counts from that moment, the way the number in the app does (v73).
  if public.day_streak(nb, '2026-11-01') <> 1 then raise exception 'the first day done is a streak of 1, got %', public.day_streak(nb, '2026-11-01'); end if;

  -- At an hour that is not the night hour, no night one.
  at := ('2026-11-12'::timestamp + make_interval(hours => 41 - public.night_hour(nt, '2026-11-12'))) at time zone 'UTC';
  select count(*) into n from public.day_notices_now(at) x where x.user_id = nt and x.kind = 'lastcall';
  if n <> 0 then raise exception 'the night one went out at the wrong hour'; end if;
  -- At it: once, with the streak, what is left and the hours to midnight.
  at := ('2026-11-12'::timestamp + make_interval(hours => public.night_hour(nt, '2026-11-12'))) at time zone 'UTC';
  select x.kind, x.streak, x.line, x.hours into r from public.day_notices_now(at) x where x.user_id = nt;
  if r.kind is distinct from 'lastcall' or r.streak is distinct from 11 or r.line is distinct from '10 pushups'
     or r.hours is distinct from 24 - public.night_hour(nt, '2026-11-12') then
    raise exception 'at nt''s night hour: lastcall, streak 11, 10 pushups, got %', r;
  end if;
  select count(*) into n from public.day_notices_now(at) x where x.user_id = nt;
  if n <> 0 then raise exception 'the night one went out twice'; end if;
  -- Done today: nothing.
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (7101, nt, 'pushups', 10, '7101/n/13.mp4', '2026-11-13');
  at := ('2026-11-13'::timestamp + make_interval(hours => public.night_hour(nt, '2026-11-13'))) at time zone 'UTC';
  select count(*) into n from public.day_notices_now(at) x where x.user_id = nt and x.kind = 'lastcall';
  if n <> 0 then raise exception 'somebody done for the day got the night one'; end if;
  -- A challenge notice earlier the same day means no night one.
  insert into public.day_reminders (user_id, day, kind) values (nb, '2026-11-07', 'challenge');
  at := ('2026-11-07'::timestamp + make_interval(hours => public.night_hour(nb, '2026-11-07'))) at time zone 'UTC';
  select count(*) into n from public.day_notices_now(at) x where x.user_id = nb and x.kind = 'lastcall';
  if n <> 0 then raise exception 'the night one went out beside a challenge notice'; end if;
  -- Only the night one carries a streak.
  if exists (select 1 from public.day_notices_now(at) x where x.kind <> 'lastcall' and x.streak is not null) then
    raise exception 'a streak on a notice that is not the night one';
  end if;
end $$;
\echo PASS: the night one, at 8 or 9, with the streak

-- Ten pieces of media a post: the live take and up to nine extras, no more.
do $$
declare u uuid := '00000000-0000-0000-0000-0000000000e9';
  nine jsonb := (select jsonb_agg(jsonb_build_object('key', '5/' || u || '/' || i || '.jpg', 'kind', 'photo')) from generate_series(1, 9) i);
  ten jsonb := (select jsonb_agg(jsonb_build_object('key', '5/' || u || '/' || i || '.jpg', 'kind', 'photo')) from generate_series(1, 10) i);
begin
  if not public.extras_ok(nine, 5, u) then raise exception 'nine extras should be allowed'; end if;
  if public.extras_ok(ten, 5, u) then raise exception 'ten extras should not be allowed'; end if;
end $$;
\echo PASS: up to nine extras on a post

-- v72: a phone's notifications follow whoever is signed in on it. Ari had the phone and
-- its countdown card; Sam signs in on it and claims it; Sam signs out and releases it.
set role app;
do $$
declare ari uuid := '11111111-1111-1111-1111-111111111111'; sam uuid := '22222222-2222-2222-2222-222222222222';
  ep text := 'apns:00aa11bb22cc33dd44ee'; n int;
begin
  perform set_config('test.uid', ari::text, true);
  perform public.claim_push(ep);
  insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day, endpoint)
    values ('card-ari', ari, repeat('a', 32), now() + interval '2 hours', current_date, ep);
  if (select user_id from public.push_subscriptions where endpoint = ep) is distinct from ari then
    raise exception 'claim_push did not register the phone for ari';
  end if;
  -- Sam on the same phone: row level security alone would refuse this, which was the bug.
  perform set_config('test.uid', sam::text, true);
  begin
    insert into public.push_subscriptions (endpoint, user_id, p256dh, auth) values (ep, sam, '', '')
      on conflict (endpoint) do update set user_id = excluded.user_id;
    raise exception 'row level security let sam take ari''s row by hand';
  exception when insufficient_privilege then null;
  end;
  perform public.claim_push(ep);
  reset role;
  if (select user_id from public.push_subscriptions where endpoint = ep) is distinct from sam then
    raise exception 'claim_push did not move the phone to sam';
  end if;
  select count(*) into n from public.live_activity_tokens where endpoint = ep;
  if n <> 0 then raise exception 'ari''s countdown card stayed on sam''s phone'; end if;
  set role app;
  -- Claiming again changes nothing.
  perform public.claim_push(ep, 'k', 'a');
  -- Ari cannot release what is no longer theirs.
  perform set_config('test.uid', ari::text, true);
  perform public.release_push(ep);
  reset role;
  if (select user_id from public.push_subscriptions where endpoint = ep) is distinct from sam then
    raise exception 'ari released sam''s phone';
  end if;
  set role app;
  perform set_config('test.uid', sam::text, true);
  perform public.release_push(ep);
  reset role;
  select count(*) into n from public.push_subscriptions where endpoint = ep;
  if n <> 0 then raise exception 'release_push left the row behind'; end if;
  set role app;
  -- Signed out: neither does anything.
  perform set_config('test.uid', '', true);
  begin perform public.claim_push(ep); raise exception 'claimed while signed out';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
do $$ begin
  if has_function_privilege('anon', 'public.claim_push(text, text, text)', 'execute')
     or has_function_privilege('anon', 'public.release_push(text)', 'execute') then
    raise exception 'anon can call claim_push or release_push';
  end if;
end $$;
\echo PASS: notifications follow whoever is signed in on the phone

-- ---- v73: who still owes something, for the nudge in a push. Saturday 12 December 2026, noon UTC.
reset role;
insert into auth.users (id) select ('73100000-0000-0000-0000-00000000000' || i)::uuid from generate_series(1, 4) i;
insert into public.profiles (id, username, tz) values
  ('73100000-0000-0000-0000-000000000001', 'v73o1', 'UTC'), ('73100000-0000-0000-0000-000000000002', 'v73o2', 'UTC'),
  ('73100000-0000-0000-0000-000000000003', 'v73o3', 'Pacific/Auckland'), ('73100000-0000-0000-0000-000000000004', 'v73o4', null);
insert into public.groups (id, name, quotas, schedule, active_days, per_week) overriding system value values
  (73101, 'd', '[{"metric":"reps","target":10}]', 'daily', '{0,1,2,3,4,5,6}', null),
  (73102, 's', '[{"metric":"reps","target":10}]', 'days', '{1,2,3,4,5}', null),
  (73103, 'w', '[{"metric":"reps","target":10}]', 'weekly', '{0,1,2,3,4,5,6}', 2),
  (73104, 'm', '[{"metric":"reps","target":100}]', 'monthly', '{0,1,2,3,4,5,6}', null),
  (73105, 'y', '[{"metric":"reps","target":100}]', 'yearly', '{0,1,2,3,4,5,6}', null);
insert into public.group_members (group_id, user_id) select g, ('73100000-0000-0000-0000-00000000000' || i)::uuid
  from generate_series(73101, 73105) g, generate_series(1, 4) i;
insert into public.posts (group_id, user_id, metric, amount, video_path, day) values
  -- daily: 1 done, 2 short, 3 done on the 12th but already on the 13th in Auckland, 4 nothing
  (73101, '73100000-0000-0000-0000-000000000001', 'reps', 10, 'x', '2026-12-12'),
  (73101, '73100000-0000-0000-0000-000000000002', 'reps', 9, 'x', '2026-12-12'),
  (73101, '73100000-0000-0000-0000-000000000003', 'reps', 10, 'x', '2026-12-12'),
  -- two days a week: 1 made it, 2 has one and not today, 3 (the 13th) one of them today, 4 today only
  (73103, '73100000-0000-0000-0000-000000000001', 'reps', 10, 'x', '2026-12-08'),
  (73103, '73100000-0000-0000-0000-000000000001', 'reps', 10, 'x', '2026-12-09'),
  (73103, '73100000-0000-0000-0000-000000000002', 'reps', 10, 'x', '2026-12-08'),
  (73103, '73100000-0000-0000-0000-000000000003', 'reps', 10, 'x', '2026-12-13'),
  (73103, '73100000-0000-0000-0000-000000000004', 'reps', 10, 'x', '2026-12-12'),
  -- a month and a year: 1 has the total, over days; 2 does not; 3 made last month's only
  (73104, '73100000-0000-0000-0000-000000000001', 'reps', 60, 'x', '2026-12-02'),
  (73104, '73100000-0000-0000-0000-000000000001', 'reps', 40, 'x', '2026-12-05'),
  (73104, '73100000-0000-0000-0000-000000000002', 'reps', 60, 'x', '2026-12-05'),
  (73104, '73100000-0000-0000-0000-000000000003', 'reps', 100, 'x', '2026-11-05'),
  (73105, '73100000-0000-0000-0000-000000000001', 'reps', 100, 'x', '2026-02-05'),
  (73105, '73100000-0000-0000-0000-000000000003', 'reps', 100, 'x', '2025-12-31');
do $$
declare got text; r record;
begin
  for r in select * from (values (73101, '2,3,4', 'a day'), (73102, '', 'set days, on a day off'), (73103, '2', 'a week'),
                                 (73104, '2,3,4', 'a month'), (73105, '2,3,4', 'a year')) v(g, want, what) loop
    select coalesce(string_agg(right(user_id::text, 1), ',' order by user_id), '') into got from public.group_owing(r.g, '2026-12-12 12:00Z');
    if got <> r.want then raise exception 'who still owes %: wanted (%), got (%)', r.what, r.want, got; end if;
  end loop;
end $$;
-- One Apple token for everybody, until it is old or the key changes; and only the functions can ask.
do $$
declare a text; b text;
begin
  select token into a from public.share_push_token('K1', 'first');
  select token into b from public.share_push_token('K1', 'second');
  if a <> 'first' or b <> 'first' then raise exception 'a second instance should be given the token in use, got % and %', a, b; end if;
  update private.push_token set made_at = now() - interval '46 minutes';
  if (select token from public.share_push_token('K1', 'third')) <> 'third' then raise exception 'an old token was kept'; end if;
  if (select made_at from public.share_push_token('K1', 'fourth')) < now() - interval '1 minute' then raise exception 'a new token kept the old one''s age'; end if;
  if (select token from public.share_push_token('K2', 'fifth')) <> 'fifth' then raise exception 'another key''s token was handed out'; end if;
  delete from private.push_token;
  if has_function_privilege('authenticated', 'public.share_push_token(text, text)', 'execute') or has_function_privilege('anon', 'public.share_push_token(text, text)', 'execute')
     or has_function_privilege('authenticated', 'public.group_owing(bigint, timestamptz)', 'execute') then raise exception 'v73''s functions are the servers'' only'; end if;
end $$;
\echo PASS: who a push nudges, and one Apple token for every function
-- Words that go out once: the same client_id from the same person is refused, null never is,
-- and an edit cannot change it.
insert into public.messages (group_id, user_id, body, client_id) values (73101, '73100000-0000-0000-0000-000000000001', 'once', '73200000-0000-4000-8000-000000000001');
insert into public.messages (group_id, user_id, body, client_id) values (73101, '73100000-0000-0000-0000-000000000002', 'once', '73200000-0000-4000-8000-000000000001');
insert into public.messages (group_id, user_id, body) values (73101, '73100000-0000-0000-0000-000000000001', 'old app'), (73101, '73100000-0000-0000-0000-000000000001', 'old app');
do $$
declare p bigint := (select min(id) from public.posts where group_id = 73101);
begin
  begin
    insert into public.messages (group_id, user_id, body, client_id) values (73101, '73100000-0000-0000-0000-000000000001', 'once', '73200000-0000-4000-8000-000000000001');
    raise exception 'a message went in twice';
  exception when unique_violation then null; end;
  insert into public.comments (post_id, user_id, body, client_id) values (p, '73100000-0000-0000-0000-000000000001', 'once', '73200000-0000-4000-8000-000000000001');
  begin
    insert into public.comments (post_id, user_id, body, client_id) values (p, '73100000-0000-0000-0000-000000000001', 'once', '73200000-0000-4000-8000-000000000001');
    raise exception 'a comment went in twice';
  exception when unique_violation then null; end;
  update public.messages set body = 'edited', client_id = null where client_id is not null and user_id = '73100000-0000-0000-0000-000000000001';
  if not exists (select 1 from public.messages where body = 'edited' and edited_at is not null and client_id = '73200000-0000-4000-8000-000000000001') then raise exception 'an edit changed the id a message was sent under'; end if;
end $$;
\echo PASS: a message or a comment sent twice goes in once

-- ---- v74: finding, joining, leaving and deleting groups
-- Accounts deleted further up have left some of their own.
delete from public.gone_files;
-- What would have been sent is written down, so "one push" can be counted.
create table public.sent74 (n serial, kind text, record jsonb);
create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
  returns bigint language plpgsql security definer as $fn$ begin
  insert into public.sent74 (kind, record) values (body->>'kind', body->'record'); return 1; end $fn$;
insert into private.config (key, value) values ('hook_secret', 's74') on conflict (key) do update set value = 's74';
insert into auth.users (id, email) select ('74000000-0000-0000-0000-00000000000' || n)::uuid, 'v74-' || n || '@example.test' from generate_series(1, 7) n;
insert into public.profiles (id, username, display_name, terms_accepted_at, terms_version, created_at)
  select ('74000000-0000-0000-0000-00000000000' || n)::uuid, 'crew74_' || n, 'Person ' || n, now(), '2026-12-27', now() - n * interval '1 day' from generate_series(1, 7) n
  on conflict (id) do update set username = excluded.username, display_name = excluded.display_name, terms_accepted_at = now(), terms_version = excluded.terms_version, created_at = excluded.created_at;
insert into public.groups (id, name, goal, quotas, created_by, forfeit) overriding system value values
  (74001, 'Lock In 74', 'a private bio', '[{"metric":"pushups","target":100}]', '74000000-0000-0000-0000-000000000001', 'a private forfeit'),
  (74002, 'Old Terms 74', '', '[{"metric":"pages","target":10}]', '74000000-0000-0000-0000-000000000005', null);
insert into public.group_members (group_id, user_id, joined_at) values
  (74001, '74000000-0000-0000-0000-000000000001', now() - interval '9 days'),
  (74001, '74000000-0000-0000-0000-000000000002', now() - interval '3 days'),
  (74001, '74000000-0000-0000-0000-000000000003', null),
  (74001, '74000000-0000-0000-0000-000000000004', null),
  (74002, '74000000-0000-0000-0000-000000000005', now());
update public.profiles set terms_version = '2026-11-17' where username = 'crew74_5';
truncate public.sent74;
create or replace function public.as74(n int) returns void language sql as $$ select set_config('test.uid', '74000000-0000-0000-0000-00000000000' || n, false) $$;
grant execute on function public.as74(int) to authenticated;
grant usage on schema public, auth to authenticated;

set role authenticated;
do $$
declare r jsonb; n int;
begin
  perform public.as74(6);
  r := public.find_groups('LOCK in 74');
  if jsonb_array_length(r->'groups') <> 1 then raise exception 'the group was not found: %', r; end if;
  if (select string_agg(k, ',' order by k) from jsonb_object_keys(r->'groups'->0) k) <> 'active_days,avatar_path,id,name,people,per_week,quotas,requested,schedule' then
    raise exception 'a search says something about a group it should not: %', r->'groups'->0; end if;
  if (r->'groups'->0->>'people')::int <> 4 or (r->'groups'->0->>'requested')::boolean then raise exception 'wrong card: %', r; end if;
  if r::text ~ 'private|crew74_|Person' then raise exception 'a search gave something private away: %', r; end if;
  if jsonb_array_length(public.find_groups('Old Terms 74')->'groups') <> 0 then raise exception 'a group whose owner has not agreed was found'; end if;
  if jsonb_array_length(public.find_groups('crew74_5')->'people') <> 0 then raise exception 'somebody who has not agreed was found'; end if;
  if jsonb_array_length(public.groups_of_person('74000000-0000-0000-0000-000000000005')) <> 0 then raise exception 'and their groups were listed'; end if;
  r := public.find_groups('@crew74_2');
  if jsonb_array_length(r->'people') <> 1 or (r->'people'->0->>'groups')::int <> 1 then raise exception 'a person was not found: %', r; end if;
  if jsonb_array_length(public.groups_of_person('74000000-0000-0000-0000-000000000002')) <> 1 then raise exception 'their groups were not listed'; end if;
  if jsonb_array_length(public.find_groups('%%%')->'groups') + jsonb_array_length(public.find_groups('__')->'groups') <> 0 then raise exception 'a pattern was taken as one'; end if;
  if jsonb_array_length(public.find_groups('l')->'groups') <> 0 then raise exception 'one letter searched'; end if;
  if (select count(*) from public.groups where id = 74001) + (select count(*) from public.group_members where group_id = 74001) <> 0 then raise exception 'the tables themselves were opened'; end if;
  -- Already in it: nothing to ask for.
  perform public.as74(2);
  if jsonb_array_length(public.find_groups('Lock In 74')->'groups') <> 0 then raise exception 'a group you are in was offered'; end if;
  -- Blocked, either way round.
  perform public.as74(7);
  insert into public.blocks (by_user, user_id) values ('74000000-0000-0000-0000-000000000007', '74000000-0000-0000-0000-000000000001');
  if jsonb_array_length(public.find_groups('Lock In 74')->'groups') + jsonb_array_length(public.find_groups('crew74_1')->'people') <> 0 then raise exception 'somebody you blocked was found'; end if;
  begin perform public.ask_to_join(74001); raise exception 'asked through a block'; exception when raise_exception then if sqlerrm like 'asked%' then raise; end if; end;
  perform public.as74(1);
  if jsonb_array_length(public.find_groups('crew74_7')->'people') <> 0 then raise exception 'and they found you'; end if;
end $$;
\echo PASS: a search says the picture, name, goal and size, and only to and about people it may

do $$
declare rid bigint;
begin
  perform public.as74(6);
  if public.ask_to_join(74001) <> 'requested' or public.ask_to_join(74001) <> 'requested' then raise exception 'asking failed'; end if;
  if not (public.find_groups('Lock In 74')->'groups'->0->>'requested')::boolean then raise exception 'not shown as requested'; end if;
  if (select count(*) from public.join_requests) + (select count(*) from public.join_requests_for_me()) <> 0 then raise exception 'the person asking can read requests'; end if;
  perform public.as74(2);
  if (select count(*) from public.join_requests) + (select count(*) from public.join_requests_for_me()) <> 0 then raise exception 'a member who is not the owner can read requests'; end if;
  perform public.as74(1);
  if (select count(*) from public.join_requests) <> 1 then raise exception 'the owner cannot see it'; end if;
  select id into rid from public.join_requests_for_me();
  perform public.as74(2);
  begin perform public.answer_join(rid, true); raise exception 'a member answered it'; exception when raise_exception then if sqlerrm like 'a member%' then raise; end if; end;
  perform public.as74(6);
  begin perform public.answer_join(rid, true); raise exception 'they let themselves in'; exception when raise_exception then if sqlerrm like 'they let%' then raise; end if; end;
  begin insert into public.join_requests (group_id, user_id) values (74001, auth.uid()); raise exception 'wrote one by hand'; exception when insufficient_privilege then null; end;
  begin insert into public.group_members (group_id, user_id) values (74001, auth.uid()); raise exception 'walked in'; exception when insufficient_privilege or check_violation then null; end;
  -- Taken back, and asked again: one push for the two.
  perform public.cancel_join(74001);
  if (public.find_groups('Lock In 74')->'groups'->0->>'requested')::boolean then raise exception 'still requested'; end if;
  perform public.as74(1);
  if (select count(*) from public.join_requests_for_me()) <> 0 then raise exception 'a cancelled one is still waiting'; end if;
  perform public.as74(6); perform public.ask_to_join(74001);
  -- No, silently.
  perform public.as74(1);
  perform public.answer_join(rid, false);
  if (select count(*) from public.join_requests_for_me()) <> 0 then raise exception 'a declined one is still waiting'; end if;
  perform public.as74(6);
  if not (public.find_groups('Lock In 74')->'groups'->0->>'requested')::boolean then raise exception 'a no gave itself away'; end if;
  perform public.cancel_join(74001);
  if public.ask_to_join(74001) <> 'requested' then raise exception 'and gave itself away on asking again'; end if;
  perform public.as74(1);
  if (select count(*) from public.join_requests_for_me()) <> 0 then raise exception 'asked again inside the week'; end if;
end $$;
reset role; select set_config('test.uid', '', false);
do $$ begin
  if (select count(*) from public.sent74 where kind = 'join_request') <> 1 or (select count(*) from public.sent74) <> 1 then raise exception 'expected one push, got %', (select jsonb_agg(kind) from public.sent74); end if;
end $$;
update public.join_requests set answered_at = now() - interval '8 days', told_at = now() - interval '8 days';
set role authenticated;
do $$
declare rid bigint;
begin
  perform public.as74(6); perform public.ask_to_join(74001);
  perform public.as74(1);
  select id into rid from public.join_requests_for_me();
  if rid is null then raise exception 'could not ask again after the week'; end if;
  perform public.answer_join(rid, true); perform public.answer_join(rid, true);
  if not exists (select 1 from public.group_members where group_id = 74001 and user_id = '74000000-0000-0000-0000-000000000006') then raise exception 'accepting let nobody in'; end if;
end $$;
reset role; select set_config('test.uid', '', false);
do $$ begin
  if (select count(*) from public.sent74 where kind = 'join_accepted') <> 1 or (select count(*) from public.sent74 where kind = 'join_request') <> 2 then raise exception 'pushes: %', (select jsonb_agg(kind) from public.sent74); end if;
end $$;
-- Twenty a day, whatever became of them.
insert into public.groups (id, name, quotas, created_by) overriding system value select 74100 + n, 'Many ' || n, '[]', '74000000-0000-0000-0000-000000000002' from generate_series(1, 12) n;
insert into public.group_members (group_id, user_id) select 74100 + n, '74000000-0000-0000-0000-000000000002' from generate_series(1, 12) n;
set role authenticated;
do $$
declare n int := 0;
begin
  perform public.as74(4);
  begin
    for i in 1..12 loop perform public.ask_to_join(74100 + i); n := n + 1; end loop;
  exception when raise_exception then null; end;
  if n < 9 or n > 10 then raise exception 'the limit on asking let % through', n; end if;
end $$;
\echo PASS: asking, cancelling, a silent no, a yes, and only the owner answers

do $$
begin
  -- A member cannot make the group theirs; everything else about it they still can.
  perform public.as74(2);
  update public.groups set created_by = auth.uid(), name = 'Lock In 74!' where id = 74001;
  if (select created_by from public.groups where id = 74001) <> '74000000-0000-0000-0000-000000000001' or (select name from public.groups where id = 74001) <> 'Lock In 74!' then raise exception 'a member took the group, or could not rename it'; end if;
  delete from public.group_members where group_id = 74001 and user_id = auth.uid();
  if not public.is_member(74001) then raise exception 'a row deleted by hand is a way out that settles nothing'; end if;
  begin perform public.delete_group(74001, 'Lock In 74!'); raise exception 'a member deleted it'; exception when raise_exception then if sqlerrm like 'a member%' then raise; end if; end;
  if public.leave_group(74001) <> 'left' then raise exception 'leaving failed'; end if;
  -- The owner: 3 and 4 have no joined_at, and 4's account is the older.
  perform public.as74(1);
  if public.leave_group(74001) <> 'left' then raise exception 'the owner could not leave'; end if;
  begin perform public.leave_group(74001); raise exception 'left twice'; exception when raise_exception then if sqlerrm like 'left twice' then raise; end if; end;
end $$;
reset role; select set_config('test.uid', '', false);
do $$ begin
  if (select created_by from public.groups where id = 74001) <> '74000000-0000-0000-0000-000000000004' then raise exception 'the wrong person owns it now'; end if;
end $$;
\echo PASS: leaving hands the group to whoever has been in it longest

-- The end of one, with a bit of everything in it.
insert into public.posts (id, group_id, user_id, metric, amount, video_path, video_store, day, extras) overriding system value values
  (74201, 74001, '74000000-0000-0000-0000-000000000003', 'pushups', 50, '74001/74000000-0000-0000-0000-000000000003/a.mp4', 'r2', current_date, '[{"key":"74001/74000000-0000-0000-0000-000000000003/x.mp4","kind":"video"},{"key":"74001/74000000-0000-0000-0000-000000000003/y.jpg","kind":"photo"}]'),
  (74202, 74001, '74000000-0000-0000-0000-000000000002', 'pushups', 50, '74001/u2/b.jpg', null, current_date, null),
  (74203, 74001, '74000000-0000-0000-0000-000000000006', 'pushups', 50, '74001/u6/held.mp4', 'r2', current_date, null);
insert into storage.objects (bucket_id, name) values ('proof', '74001/u2/b.jpg'), ('avatars', 'g/74001/pic.jpg'), ('avatars', 'g/740011/not.jpg'), ('proof', '740011/not.mp4');
insert into public.badges (user_id, streak) values ('74000000-0000-0000-0000-000000000003', 10);
insert into public.messages (group_id, user_id, body) values (74001, '74000000-0000-0000-0000-000000000003', 'hi');
insert into public.wheels (id, group_id, name, every_days, starts_on, created_by) overriding system value values (74301, 74001, 'w', 1, current_date, '74000000-0000-0000-0000-000000000004');
insert into public.spins (id, wheel_id, user_id, cycle, results) overriding system value values (74401, 74301, '74000000-0000-0000-0000-000000000003', 1, '[]');
update public.posts set spin_id = 74401 where id = 74201;
update public.profiles set shown_groups = '{74001}' where username = 'crew74_3';
insert into public.reports (by_user, user_id, what, thing_id, group_id, reason) values ('74000000-0000-0000-0000-000000000003', '74000000-0000-0000-0000-000000000006', 'post', 74203, 74001, 'spam');
insert into public.strikes (user_id, report_id) select user_id, id from public.reports where thing_id = 74203 and what = 'post';
truncate public.sent74;
set role authenticated;
do $$
begin
  perform public.as74(4);
  begin perform public.delete_group(74001, 'something else'); raise exception 'any name would do'; exception when raise_exception then if sqlerrm like 'any name%' then raise; end if; end;
  begin perform public.delete_group(74001, 'lock in 74!'); raise exception 'deleted under review'; exception when raise_exception then if sqlerrm not like '%under review, so%' then raise; end if; end;
end $$;
reset role; select set_config('test.uid', '', false);
update public.reports set resolved_at = now(), resolution = 'kept' where thing_id = 74203 and what = 'post';
truncate public.sent74;
set role authenticated;
do $$ begin perform public.as74(4); perform public.delete_group(74001, ' lock in  74! '); end $$;
reset role; select set_config('test.uid', '', false);
do $$
declare got text;
begin
  if exists (select 1 from public.groups where id = 74001) or exists (select 1 from public.posts where group_id = 74001) or exists (select 1 from public.messages where group_id = 74001)
     or exists (select 1 from public.wheels where group_id = 74001) or exists (select 1 from public.spins where id = 74401) or exists (select 1 from public.join_requests where group_id = 74001) then raise exception 'something of the group is left'; end if;
  if not exists (select 1 from public.badges where user_id = '74000000-0000-0000-0000-000000000003') then raise exception 'a badge went with it'; end if;
  if not exists (select 1 from public.reports r join public.strikes s on s.report_id = r.id where r.thing_id = 74203 and r.media_path = '74001/u6/held.mp4') then raise exception 'the report or its strike went with it'; end if;
  if exists (select 1 from public.profiles where 74001 = any(shown_groups)) then raise exception 'still on a profile'; end if;
  select string_agg(store || ':' || path, ' ' order by store, path) into got from public.gone_files;
  if got <> 'avatars:g/74001/pic.jpg proof:74001/u2/b.jpg r2:74001/74000000-0000-0000-0000-000000000003/a.mp4 r2:74001/74000000-0000-0000-0000-000000000003/a.mp4.jpg r2:74001/74000000-0000-0000-0000-000000000003/x.mp4 r2:74001/74000000-0000-0000-0000-000000000003/x.mp4.jpg r2:74001/74000000-0000-0000-0000-000000000003/y.jpg' then raise exception 'files left to remove: %', got; end if;
  if (select count(*) from public.sent74) <> 1 or (select record->'people' from public.sent74) @> '["74000000-0000-0000-0000-000000000004"]' or jsonb_array_length((select record->'people' from public.sent74)) <> 2
     or (select record->>'name' from public.sent74) <> 'Lock In 74!' then raise exception 'the crew is told once each, and not whoever did it: %', (select jsonb_agg(record) from public.sent74); end if;
  -- Handed out once, again later if it did not go, and never once it is crossed off.
  if (select count(*) from public.gone_files_due(3)) <> 3 or (select count(*) from public.gone_files_due(100)) <> 4 or (select count(*) from public.gone_files_due(100)) <> 0 then raise exception 'files are not handed out once'; end if;
  perform public.gone_files_done(array(select id from public.gone_files where store = 'r2'));
  update public.gone_files set next_at = now();
  if (select count(*) from public.gone_files_due(100)) <> 2 then raise exception 'a file that did not go is not tried again'; end if;
  if (select min(next_at) from public.gone_files) < now() + interval '15 minutes' then raise exception 'and is not left longer each time'; end if;
  delete from public.gone_files;
end $$;
\echo PASS: deleting a group takes all of it, leaves reports, strikes and badges, and lists its files

-- The last one out, and an account deleted.
insert into public.groups (id, name, quotas, created_by) overriding system value values (74003, 'Handed', '[]', '74000000-0000-0000-0000-000000000003'), (74004, 'Alone', '[]', '74000000-0000-0000-0000-000000000003');
insert into public.group_members (group_id, user_id) values (74003, '74000000-0000-0000-0000-000000000003'), (74003, '74000000-0000-0000-0000-000000000006'), (74004, '74000000-0000-0000-0000-000000000003');
insert into public.posts (group_id, user_id, metric, amount, video_path, video_store, day) values (74004, '74000000-0000-0000-0000-000000000003', 'pushups', 1, '74004/u3/z.jpg', 'r2', current_date);
set role authenticated;
do $$ begin perform public.as74(3); perform public.delete_account(); perform public.as74(6); if public.leave_group(74003) <> 'deleted' then raise exception 'the last one out left a group behind'; end if; end $$;
reset role; select set_config('test.uid', '', false);
do $$ begin
  if exists (select 1 from auth.users where id = '74000000-0000-0000-0000-000000000003') or exists (select 1 from public.groups where id in (74003, 74004)) then raise exception 'an account or its groups are left'; end if;
  if (select string_agg(path, ' ') from public.gone_files) <> '74004/u3/z.jpg' then raise exception 'and its files are not listed'; end if;
end $$;
do $$
declare f text;
begin
  foreach f in array array['findable(uuid)', 'group_card(bigint,uuid)', 'can_find_group(bigint,uuid)', 'end_group(bigint)', 'hand_on_group(bigint,uuid)', 'gone_files_due(int)', 'gone_files_done(bigint[])', 'tell_notify(text,jsonb)'] loop
    if has_function_privilege('authenticated', 'public.' || f, 'execute') or has_function_privilege('anon', 'public.' || f, 'execute') then raise exception '% is open', f; end if;
  end loop;
  foreach f in array array['find_groups(text)', 'groups_of_person(uuid)', 'ask_to_join(bigint)', 'answer_join(bigint,boolean)', 'leave_group(bigint)', 'delete_group(bigint,text)'] loop
    if has_function_privilege('anon', 'public.' || f, 'execute') then raise exception '% is open to the anon key', f; end if;
  end loop;
end $$;
delete from auth.users where id::text like '74000000-%';
select set_config('test.uid', '', false);
\echo PASS: the last one out ends the group, and a deleted account hands its groups on

-- ---- v75: decimals
insert into auth.users (id, email) select ('75000000-0000-0000-0000-00000000000' || n)::uuid, 'v75-' || n || '@example.test' from generate_series(1, 2) n;
insert into public.profiles (id, username, tz, created_at) select ('75000000-0000-0000-0000-00000000000' || n)::uuid, 'dec' || n, 'UTC', now() - interval '9 days' from generate_series(1, 2) n
  on conflict (id) do update set username = excluded.username, tz = excluded.tz, created_at = excluded.created_at;
select set_config('test.uid', '', false);
insert into public.groups (id, name, quotas, created_by) overriding system value values
  (75001, 'Runners', '[{"metric":"miles","target":7,"exact":6.5},{"metric":"pushups","target":50}]', '75000000-0000-0000-0000-000000000001'),
  (75002, 'Raw', '[{"metric":"miles","target":3.254}]', '75000000-0000-0000-0000-000000000001');
insert into public.group_members (group_id, user_id) select 75001, id from public.profiles where id::text like '75000000-%';
do $$
declare q jsonb; r record; d date := (now() at time zone 'UTC')::date; u uuid := '75000000-0000-0000-0000-000000000001'; pid bigint;
begin
  -- An older phone never reads a goal that is not whole.
  if exists (select 1 from public.groups, jsonb_array_elements(quotas) e where id in (75001, 75002) and (e->>'target')::numeric <> trunc((e->>'target')::numeric)) then raise exception 'an older phone is sent a decimal goal'; end if;
  if (select quotas from public.groups where id = 75002) <> '[{"metric":"miles","target":4,"exact":3.25}]' then raise exception 'a decimal target is not kept as two numbers'; end if;
  -- An older app saves the group: the goal it left alone keeps its decimals, one it changed does not.
  update public.groups set quotas = '[{"metric":"miles","target":7},{"metric":"pushups","target":60}]' where id = 75001;
  if (select quotas from public.groups where id = 75001) <> '[{"metric":"miles","target":7,"exact":6.5},{"metric":"pushups","target":60}]' then raise exception 'an older app loses the decimals: %', (select quotas from public.groups where id = 75001); end if;
  update public.groups set quotas = '[{"metric":"miles","target":7,"exact":7}]' where id = 75001;
  if (select quotas from public.groups where id = 75001) <> '[{"metric":"miles","target":7}]' then raise exception 'a goal made whole on purpose is put back'; end if;
  update public.groups set quotas = '[{"metric":"miles","target":7,"exact":6.5}]' where id = 75001;

  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (75001, u, 'miles', 3.25, '75001/a/a.mp4', d) returning id into pid;
  select * into r from public.quota_owed(75001, u, d);
  if r.owed::text <> '3.25' then raise exception 'what is left is %', r.owed; end if;
  if (select count(*) from public.group_owing(75001) g where g.user_id = u) <> 1 or public.goal_done(u, d) then raise exception 'half way is not done'; end if;
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (75001, u, 'miles', 3.25, '75001/a/b.mp4', d);
  if exists (select 1 from public.quota_owed(75001, u, d)) or not public.goal_done(u, d) then raise exception '3.25 twice is 6.5, and done'; end if;
  if public.day_streak(u, d) <> 1 then raise exception 'and it counts for the streak'; end if;
  if (select amount::text from public.award_top(75001, d, d) limit 1) <> '3.25' then raise exception 'the award drops the decimals'; end if;

  -- Part of a post, in decimals.
  perform set_config('test.uid', '75000000-0000-0000-0000-000000000002', true);
  insert into public.flags (post_id, by_user, reason, amount) values (pid, '75000000-0000-0000-0000-000000000002', 'Looks off', 1.5);
  update public.flags set outcome = 'upheld' where post_id = pid;
  if (select f.amount from public.flags f where f.post_id = pid) <> 1.5 or public.post_counted(pid, 3.25) <> 1.75 then raise exception 'a decimal flag does not cut a decimal amount'; end if;
  if (select owed::text from public.quota_owed(75001, u, d)) <> '1.5' then raise exception 'and what is left has a trailing zero or is wrong'; end if;

  perform set_config('test.uid', '', true);
  begin insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (75001, u, 'miles', 3.255, 'x', d); raise exception 'three decimals went in';
  exception when check_violation then null; end;
  begin insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (75001, u, 'miles', 'NaN', 'x', d); raise exception 'not a number went in';
  exception when check_violation then null; end;
end $$;
do $$ declare f text; begin
  foreach f in array array['quota_owed(bigint,uuid,date)', 'award_top(bigint,date,date)', 'day_notices_now(timestamptz)'] loop
    if has_function_privilege('authenticated', 'public.' || f, 'execute') or has_function_privilege('anon', 'public.' || f, 'execute') then raise exception '% is open', f; end if;
  end loop;
  if not has_function_privilege('authenticated', 'public.held_posts()', 'execute') or has_function_privilege('anon', 'public.held_posts()', 'execute') then raise exception 'held_posts lost its grants'; end if;
end $$;
delete from public.groups where id in (75001, 75002);
delete from auth.users where id::text like '75000000-%';
\echo PASS: decimals go in, add up and come out exactly, and an older phone only ever reads whole goals

-- ---- v76: @mentions
insert into auth.users (id, email) select ('76000000-0000-0000-0000-00000000000' || n)::uuid, 'v76-' || n || '@example.test' from generate_series(1, 6) n;
insert into public.profiles (id, username, tz) select ('76000000-0000-0000-0000-00000000000' || n)::uuid, 'ment_' || n, 'Pacific/Kiritimati' from generate_series(1, 6) n
  on conflict (id) do update set username = excluded.username, tz = excluded.tz;
insert into public.groups (id, name, quotas, created_by) overriding system value values (76001, 'Talkers', '[{"metric":"pushups","target":50}]', '76000000-0000-0000-0000-000000000001');
-- 4 has it muted, 5 has blocked 1, and 6 is not in it.
insert into public.group_members (group_id, user_id, muted) select 76001, ('76000000-0000-0000-0000-00000000000' || n)::uuid, n = 4 from generate_series(1, 5) n;
insert into public.blocks (by_user, user_id) values ('76000000-0000-0000-0000-000000000005', '76000000-0000-0000-0000-000000000001');
do $$
declare one uuid := '76000000-0000-0000-0000-000000000001'; pid bigint; c bigint; m bigint; got text; i int;
begin
  if public.names_in('hey @Ment_2, and @ment_3! not me@ment_4.com or x@ment_4 or tiktok.com/@ment_4 or @ment_4.com')
     is distinct from array['ment_2', 'ment_3'] then raise exception 'names: %', public.names_in('hey @Ment_2, and @ment_3! not me@ment_4.com or x@ment_4 or tiktok.com/@ment_4 or @ment_4.com'); end if;
  if public.names_in('(@ment_2) @ment_3. @ab @ment_44444444444444444444') is distinct from array['ment_2', 'ment_3'] then raise exception 'names at the edges'; end if;
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (76001, one, 'pushups', 5, '76001/a/a.mp4', current_date) returning id into pid;

  insert into public.comments (post_id, user_id, body) values (pid, one, '@ment_1 @ment_2 @ment_4 @ment_5 @ment_6 look') returning id into c;
  select string_agg(p.username || t.fresh, ',' order by p.username) into got from public.take_mentions('comment', c) t join public.profiles p on p.id = t.user_id;
  if got is distinct from 'ment_2true,ment_4true' then raise exception 'yourself, a stranger or somebody blocked was named, or a muted group kept a name out: %', got; end if;
  -- Edited: only whoever is new.
  update public.comments set body = '@ment_2 @ment_3 look' where id = c;
  select string_agg(p.username || t.fresh, ',' order by p.username) into got from public.take_mentions('comment', c) t join public.profiles p on p.id = t.user_id;
  if got is distinct from 'ment_2false,ment_3true' then raise exception 'an edit should only be news to the new one: %', got; end if;

  -- Everyone: not through a mute, not past a block, and three a day.
  for i in 1..4 loop
    insert into public.messages (group_id, user_id, body) values (76001, one, '@everyone round ' || i) returning id into m;
    select string_agg(p.username || t.fresh, ',' order by p.username) into got from public.take_mentions('message', m) t join public.profiles p on p.id = t.user_id;
    if got is distinct from (case when i < 4 then 'ment_2true,ment_3true' end) then raise exception 'everyone, round %: %', i, got; end if;
  end loop;
  -- By name still works after that, and somebody else has three of their own.
  insert into public.messages (group_id, user_id, body) values (76001, one, '@everyone and @ment_4') returning id into m;
  select string_agg(p.username, ',') into got from public.take_mentions('message', m) t join public.profiles p on p.id = t.user_id;
  if got is distinct from 'ment_4' then raise exception 'a name after the limit: %', got; end if;
  insert into public.messages (group_id, user_id, body) values (76001, '76000000-0000-0000-0000-000000000002', '@everyone') returning id into m;
  if (select count(*) from public.take_mentions('message', m)) <> 3 then raise exception 'one person used up everybody else''s'; end if;
  -- Tomorrow, on their clock, it works again.
  update public.mentions set created_at = created_at - interval '1 day' where by_user = one;
  insert into public.messages (group_id, user_id, body) values (76001, one, '@everyone') returning id into m;
  if (select count(*) from public.take_mentions('message', m)) <> 2 then raise exception 'the next day should start again'; end if;

  -- Nothing hidden, removed or private names anybody.
  update public.comments set removed_at = now() where id = c;
  if exists (select 1 from public.take_mentions('comment', c)) and public.moderating() then raise exception 'a removed comment names people'; end if;
  insert into public.messages (a, b, user_id, body) values (one, '76000000-0000-0000-0000-000000000002', one, '@ment_2') returning id into m;
  if exists (select 1 from public.take_mentions('message', m)) then raise exception 'a private chat has no mentions'; end if;
  if has_function_privilege('authenticated', 'public.take_mentions(text, bigint)', 'execute') or has_table_privilege('authenticated', 'public.mentions', 'select') then raise exception 'a phone can reach mentions'; end if;
end $$;
-- An edit calls out only when the words changed and there is a name in them.
insert into private.config (key, value) values ('hook_secret', 's76') on conflict (key) do update set value = 's76';
truncate public.sent74;
do $$
declare m bigint;
begin
  insert into public.messages (group_id, user_id, body) values (76001, '76000000-0000-0000-0000-000000000001', 'plain') returning id into m;
  update public.messages set body = 'still plain' where id = m;
  update public.messages set body = 'now @ment_2' where id = m;
  update public.messages set body = 'now @ment_2' where id = m;
  if (select string_agg(kind, ',' order by n) from public.sent74) <> 'message,message_edited' then raise exception 'edits sent %', (select string_agg(kind, ',' order by n) from public.sent74); end if;
end $$;
delete from private.config where key = 'hook_secret';
delete from public.groups where id = 76001;
delete from auth.users where id::text like '76000000-%';
\echo PASS: who a line names is worked out here, once each, never past a block, and no more than three times for everyone

-- ---- v77: the night countdown, started from here
insert into auth.users (id, email) select ('77000000-0000-0000-0000-00000000000' || n)::uuid, 'v77-' || n || '@example.test' from generate_series(1, 4) n;
insert into public.profiles (id, username, display_name, tz, created_at) select ('77000000-0000-0000-0000-00000000000' || n)::uuid, 'night' || n, 'Night ' || n, 'America/New_York', now() - interval '90 days' from generate_series(1, 4) n
  on conflict (id) do update set username = excluded.username, display_name = excluded.display_name, tz = excluded.tz, created_at = excluded.created_at;
select set_config('test.uid', '', false);
insert into public.groups (id, name, quotas, schedule, created_by, created_at) overriding system value values
  (77001, 'Every day', '[{"metric":"pushups","target":50},{"metric":"miles","target":4,"exact":3.25}]', 'daily', '77000000-0000-0000-0000-000000000001', now() - interval '80 days'),
  (77002, 'Also daily', '[{"metric":"pages","target":10}]', 'daily', '77000000-0000-0000-0000-000000000001', now() - interval '80 days'),
  (77003, 'Month', '[{"metric":"lb","target":10}]', 'monthly', '77000000-0000-0000-0000-000000000003', now() - interval '80 days');
insert into public.group_members (group_id, user_id, joined_at) values
  (77001, '77000000-0000-0000-0000-000000000001', now() - interval '80 days'), (77001, '77000000-0000-0000-0000-000000000002', now() - interval '80 days'),
  (77002, '77000000-0000-0000-0000-000000000001', now() - interval '80 days'),
  (77003, '77000000-0000-0000-0000-000000000003', now() - interval '80 days');
do $$
declare
  one uuid := '77000000-0000-0000-0000-000000000001'; two uuid := '77000000-0000-0000-0000-000000000002'; three uuid := '77000000-0000-0000-0000-000000000003';
  ny text := 'America/New_York'; d date := (now() at time zone 'America/New_York')::date;
  t timestamptz := (d + time '22:15') at time zone 'America/New_York'; mid timestamptz := (d + 1)::timestamp at time zone 'America/New_York';
  k uuid; k2 uuid; r record; n int; tok text := repeat('a', 64);
begin
  perform set_config('test.uid', one::text, true);
  k := public.save_countdown_start('phone-one-1', tok, ny);
  if public.save_countdown_start('phone-one-1', tok, ny) <> k then raise exception 'saving again changed the key'; end if;
  begin perform public.save_countdown_start('phone-one-1', tok, 'Mars/Base'); raise exception 'a made-up time zone went in'; exception when invalid_parameter_value then null; end;

  -- Not a minute early, and not with five minutes left.
  if public.countdown_waiting(t - interval '1 minute') and not exists (select 1 from public.live_activity_tokens) then raise exception 'waiting before 22:15'; end if;
  if exists (select 1 from public.countdown_starts_due(t - interval '1 minute')) or exists (select 1 from public.countdown_starts_due(mid - interval '4 minutes')) then raise exception 'started outside the hours'; end if;

  -- At 22:15, with what is owed and who is done.
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values
    (77001, one, 'pushups', 20, 'x', d), (77001, two, 'pushups', 50, 'x', d), (77001, two, 'miles', 3.25, 'x', d);
  if not public.countdown_waiting(t) then raise exception 'nothing waiting at 22:15'; end if;
  select * into r from public.countdown_starts_due(t);
  if r.phone is distinct from 'phone-one-1' or r.token <> tok or r.deadline <> mid or r.day <> d then raise exception 'started %', r; end if;
  if r.state <> jsonb_build_object('streak', public.day_streak(one, d), 'unit', 'day', 'left', '30 pushups and 3.25 miles and 1 more', 'crew', 'Night 2 is done') then raise exception 'the card says %', r.state; end if;
  -- Once.
  if exists (select 1 from public.countdown_starts_due(t + interval '1 minute')) then raise exception 'two cards'; end if;

  -- The phone hands the card's own token back, with nobody signed in.
  perform set_config('test.uid', '', true);
  if public.countdown_card(gen_random_uuid(), 'card-77-x', repeat('b', 64), extract(epoch from mid)) then raise exception 'any key will do'; end if;
  if public.countdown_card(k, 'card-77-x', repeat('b', 64), extract(epoch from mid) + 86400) then raise exception 'a card for another day'; end if;
  if mid > now() and not public.countdown_card(k, 'card-77-1', repeat('b', 64), extract(epoch from mid)) then raise exception 'the card was not taken'; end if;
  select * into r from public.live_activity_tokens where activity_id = 'card-77-1';
  if r.user_id <> one or r.day <> d or r.state->>'crew' <> 'Night 2 is done' or r.stage_sent <> 2 or r.phone <> 'phone-one-1' then raise exception 'the card was saved as %', r; end if;
  if not public.countdown_start_token(k, repeat('c', 64)) then raise exception 'a new start token was refused'; end if;
  if (select token from public.live_activity_starts where phone = 'phone-one-1') <> repeat('c', 64) then raise exception 'a new start token was lost'; end if;
  delete from public.live_activity_tokens where user_id = one;

  -- A card the app started itself uses the day up: swiped away, it does not come back.
  update public.live_activity_starts set started_day = null where phone = 'phone-one-1';
  insert into public.live_activity_tokens (activity_id, user_id, token, deadline, day, tz, phone) values ('card-77-2', one, repeat('d', 64), mid, d, ny, 'phone-one-1');
  delete from public.live_activity_tokens where activity_id = 'card-77-2';
  if exists (select 1 from public.countdown_starts_due(t)) then raise exception 'a card swiped away came back'; end if;

  -- Something finished in any group, and there is no card at all.
  update public.live_activity_starts set started_day = null where phone = 'phone-one-1';
  insert into public.posts (group_id, user_id, metric, amount, video_path, day) values (77002, one, 'pages', 10, 'x', d);
  if exists (select 1 from public.countdown_starts_due(t)) then raise exception 'a card for a day already done'; end if;

  -- A month asks on its last day only.
  if public.countdown_says(three, date '2026-11-29') is not null or public.countdown_says(three, date '2026-11-30')->>'left' <> '10 lb' then raise exception 'a month asks on the wrong day'; end if;
  if public.countdown_says('77000000-0000-0000-0000-000000000004', d) is not null then raise exception 'a card for somebody with no group'; end if;

  -- The next person to sign in on the phone has it, with a key of their own.
  perform set_config('test.uid', two::text, true);
  k2 := public.save_countdown_start('phone-one-1', repeat('c', 64), ny);
  if k2 = k or (select user_id from public.live_activity_starts where phone = 'phone-one-1') <> two or public.countdown_start_token(k, repeat('e', 64)) then raise exception 'the phone still answers to whoever had it'; end if;
  -- The app installed again: the same token under another name is the same phone.
  perform public.save_countdown_start('phone-one-2', repeat('c', 64), ny);
  if (select count(*) from public.live_activity_starts where token = repeat('c', 64)) <> 1 then raise exception 'one phone, two rows, two cards'; end if;
  -- Switched off.
  perform public.drop_countdown_start('phone-one-2');
  if exists (select 1 from public.live_activity_starts where user_id = two) then raise exception 'switched off and still there'; end if;
end $$;
do $$ declare f text; begin
  foreach f in array array['countdown_starts_due(timestamptz)', 'countdown_says(uuid,date)', 'goal_due_today(bigint,uuid,date)', 'countdown_waiting(timestamptz)'] loop
    if has_function_privilege('authenticated', 'public.' || f, 'execute') or has_function_privilege('anon', 'public.' || f, 'execute') then raise exception '% is open', f; end if;
  end loop;
  if has_function_privilege('anon', 'public.save_countdown_start(text,text,text,text)', 'execute') or has_table_privilege('authenticated', 'public.live_activity_starts', 'select') then raise exception 'start tokens can be reached'; end if;
end $$;
delete from public.groups where id in (77001, 77002, 77003);
delete from auth.users where id::text like '77000000-%';
\echo PASS: the night card is started once a day per phone, at 22:15 where it is, and only when it would have been from the app
