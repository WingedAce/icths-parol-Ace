-- SPECIAL ROUND SCHEDULE + NEW EVENT: a reusable Special Round for every batch.
-- Run this ONCE in Supabase -> SQL Editor, AFTER 20261125000000_special_round_timer.sql
-- (running it again is safe).
--
-- What this does (no table, policy, existing row or existing function other than
-- special_round_status() is changed):
--   * adds 2 new keys to the existing app_settings table:
--       special_round_schedule : {"target_ms": <ms since 1970>, "version": <n>}
--                                the moment the countdown ends. It replaces the
--                                old fixed December 7, 2026 deadline in the code.
--       special_round_event_id : text, a fresh id every time a NEW event is started
--   * special_round_status() now also returns deadline_ms, schedule_version and
--     event_id. Every old key is unchanged, so an old copy of the website keeps
--     working.
--   * special_round_schedule_set(target_ms, expected_version)   (developers only)
--       Saves the date/time the countdown ends and LOCKS the Special Round again
--       (the unlock switch goes OFF), so a schedule can never make the event look
--       officially unlocked: the existing system confirmation (the developer's
--       "Unlock Special Round") is needed again when the countdown ends. It never
--       touches songs, keyframes, previews, the timer length or a TEST RUN.
--       expected_version stops two developers silently overwriting each other.
--   * special_round_new_event('NEW EVENT')                     (developers only)
--       Starts a completely fresh event. In ONE transaction it deletes ONLY the
--       Special Round slot (round 4) of every group, turns the unlock OFF, clears
--       the run start, the TEST RUN and the schedule, and gives the event a new
--       id. Practice, Timed mode, rounds 1 to 3, other groups and the shared
--       Special Round song are not touched. If anything fails, nothing changes.
--   * special_round_schedule_clear(expected_version)           (developers only)
--       Goes back to "no date set": groups see the locked screen with no
--       countdown. Like every schedule change it locks the round again, and it
--       erases nothing.
--   * special_round_set() (the unlock switch) is NOT changed: a developer can still
--       unlock early, before the countdown ends.

-- Same function as before, plus: deadline_ms, schedule_version, event_id.
create or replace function public.special_round_status()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'unlocked', coalesce(
      (select (value)::text = 'true' from public.app_settings where key = 'special_round_unlocked'), false),
    'epoch', coalesce(
      (select (value)::text::int from public.app_settings where key = 'special_round_epoch'), 0),
    'song_version', (
      select updated_at from public.app_settings
      where key = 'special_round_song' and value <> 'null'::jsonb),
    'now', clock_timestamp(),
    'now_ms', public.special_round_now_ms(),
    'duration_min', coalesce(
      (select (value)::text::int from public.app_settings where key = 'special_round_duration_min'), 15),
    'run_started_at', case
      when coalesce(
        (select (value)::text = 'true' from public.app_settings where key = 'special_round_unlocked'), false)
      then coalesce(
        (select (value)::text::bigint from public.app_settings where key = 'special_round_run_started'),
        (select floor(extract(epoch from updated_at) * 1000)::bigint
           from public.app_settings where key = 'special_round_unlocked'))
      else null end,
    'test', case when public.is_admin()
      then (select value from public.app_settings where key = 'special_round_test')
      else null end,
    -- NEW: the scheduled end of the countdown (null = no date set yet).
    'deadline_ms', (
      select (value ->> 'target_ms')::bigint from public.app_settings
      where key = 'special_round_schedule' and jsonb_typeof(value) = 'object'),
    'schedule_version', coalesce(
      (select (value ->> 'version')::int from public.app_settings
        where key = 'special_round_schedule' and jsonb_typeof(value) = 'object'), 0),
    'event_id', coalesce(
      (select value #>> '{}' from public.app_settings where key = 'special_round_event_id'), '')
  );
$$;

-- Developers only: set or change when the countdown ends, and lock the round again.
-- p_target_ms is the exact moment, in ms since 1970 (the website builds it in
-- Asia/Manila, UTC+8). A moment in the past is allowed: the countdown is then over
-- at once and groups wait for the system confirmation.
create or replace function public.special_round_schedule_set(
  p_target_ms bigint,
  p_expected_version int default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cur jsonb;
  v_ver int;
  v_now bigint := public.special_round_now_ms();
begin
  if not public.is_admin() then
    raise exception 'not allowed';
  end if;
  -- Sanity range: 2000-01-01 .. 2100-01-01.
  if p_target_ms is null or p_target_ms < 946684800000 or p_target_ms > 4102444800000 then
    raise exception 'invalid schedule';
  end if;

  -- One schedule change (or new event) at a time.
  perform pg_advisory_xact_lock(hashtext('special_round_schedule'));

  select value into v_cur from public.app_settings where key = 'special_round_schedule';
  v_ver := case
    when v_cur is not null and jsonb_typeof(v_cur) = 'object'
      then coalesce((v_cur ->> 'version')::int, 0)
    else 0 end;
  if p_expected_version is not null and p_expected_version <> v_ver then
    raise exception 'schedule_conflict';
  end if;

  insert into public.app_settings (key, value, updated_at)
  values ('special_round_schedule',
          jsonb_build_object('target_ms', p_target_ms, 'version', v_ver + 1),
          clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  -- Lock again: the existing system confirmation (the unlock switch) is needed
  -- once the countdown ends. The unlock switch is the ONLY thing that opens it.
  insert into public.app_settings (key, value, updated_at)
  values ('special_round_unlocked', to_jsonb(false), clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  return jsonb_build_object(
    'target_ms', p_target_ms,
    'version', v_ver + 1,
    'state', case when p_target_ms > v_now then 'countdown' else 'waiting' end
  );
end;
$$;

-- Developers only: remove the date (back to "no date set"). Locks the round
-- again like every schedule change, and erases nothing.
create or replace function public.special_round_schedule_clear(
  p_expected_version int default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cur jsonb;
  v_ver int;
begin
  if not public.is_admin() then
    raise exception 'not allowed';
  end if;

  perform pg_advisory_xact_lock(hashtext('special_round_schedule'));

  select value into v_cur from public.app_settings where key = 'special_round_schedule';
  v_ver := case
    when v_cur is not null and jsonb_typeof(v_cur) = 'object'
      then coalesce((v_cur ->> 'version')::int, 0)
    else 0 end;
  if p_expected_version is not null and p_expected_version <> v_ver then
    raise exception 'schedule_conflict';
  end if;

  -- The version keeps counting up, so a stale editor is still refused.
  insert into public.app_settings (key, value, updated_at)
  values ('special_round_schedule',
          jsonb_build_object('target_ms', null, 'version', v_ver + 1),
          clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  insert into public.app_settings (key, value, updated_at)
  values ('special_round_unlocked', to_jsonb(false), clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  return jsonb_build_object('version', v_ver + 1, 'state', 'none');
end;
$$;

-- Developers only: start a completely new Special Round event. Needs the exact
-- confirmation text so it can't be called by accident.
create or replace function public.special_round_new_event(p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted int;
  v_event text := gen_random_uuid()::text;
begin
  if not public.is_admin() then
    raise exception 'not allowed';
  end if;
  if p_confirm is distinct from 'NEW EVENT' then
    raise exception 'confirmation required';
  end if;

  perform pg_advisory_xact_lock(hashtext('special_round_schedule'));

  -- ONLY the Special Round slot (round 4) of every group. Rounds 1 to 3, Trial,
  -- Practice (5), Timed mode (6) and everything else are left alone.
  delete from public.nodes
  where type = 'animation' and data ->> 'round' = '4';
  get diagnostics v_deleted = row_count;

  -- Locked, no run, no test run, no date. The shared song is kept on purpose.
  insert into public.app_settings (key, value, updated_at)
  values ('special_round_unlocked', to_jsonb(false), clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  delete from public.app_settings
  where key in ('special_round_run_started', 'special_round_schedule');

  insert into public.app_settings (key, value, updated_at)
  values ('special_round_test', jsonb_build_object('active', false), clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  -- Groups clear any copy of the old slot they still hold (see SongSlotGuard).
  insert into public.app_settings (key, value, updated_at)
  values ('special_round_epoch', to_jsonb(1), clock_timestamp())
  on conflict (key) do update
    set value = to_jsonb(coalesce((public.app_settings.value)::text::int, 0) + 1),
        updated_at = excluded.updated_at;

  insert into public.app_settings (key, value, updated_at)
  values ('special_round_event_id', to_jsonb(v_event), clock_timestamp())
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at;

  return jsonb_build_object('deleted_slots', v_deleted, 'event_id', v_event);
end;
$$;

revoke all on function public.special_round_status()                       from public, anon;
revoke all on function public.special_round_schedule_set(bigint, int)      from public, anon;
revoke all on function public.special_round_schedule_clear(int)            from public, anon;
revoke all on function public.special_round_new_event(text)                from public, anon;
grant execute on function public.special_round_status()                    to authenticated;
grant execute on function public.special_round_schedule_set(bigint, int)   to authenticated;  -- checks is_admin() inside
grant execute on function public.special_round_schedule_clear(int)         to authenticated;  -- checks is_admin() inside
grant execute on function public.special_round_new_event(text)             to authenticated;  -- checks is_admin() inside
