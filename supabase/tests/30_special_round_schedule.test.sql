-- Tests for 20261209000000_special_round_schedule.sql
-- Run on a scratch local Postgres (never on production), in this order:
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/tests/00_local_supabase_stubs.sql
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/migrations/20261016000000_init.sql
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/migrations/20261120000000_special_round.sql
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/migrations/20261125000000_special_round_timer.sql
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/migrations/20261209000000_special_round_schedule.sql
--   psql -v ON_ERROR_STOP=1 -d scratch -f supabase/tests/30_special_round_schedule.test.sql
\set ON_ERROR_STOP on
create or replace function pg_temp.expect_fail(sql text, needle text) returns void language plpgsql as $$
begin
  begin execute sql; exception when others then
    if sqlerrm like '%'||needle||'%' then return; end if;
    raise exception 'FAILED WITH WRONG ERROR: % (wanted %)', sqlerrm, needle;
  end;
  raise exception 'EXPECTED FAILURE (%) BUT SUCCEEDED: %', needle, sql;
end $$;
grant execute on function pg_temp.expect_fail(text,text) to public;
create or replace function pg_temp.assert(c boolean, msg text) returns void language plpgsql as $$ begin if c is not true then raise exception 'ASSERT FAILED: %', msg; end if; end $$;
grant execute on function pg_temp.assert(boolean,text) to public;

-- ---------- seed: a previous event that is unlocked, with work saved ----------
insert into auth.users values ('00000000-0000-0000-0000-0000000000aa'),('00000000-0000-0000-0000-0000000000bb');
insert into admins values ('00000000-0000-0000-0000-0000000000aa');
insert into nodes(id,parent_id,type,name,data) values
 ('gA','sec','group','Group A','{"zones":[{"id":1}]}'),
 ('gB','sec','group','Group B','{"zones":[{"id":1}]}'),
 ('a1','gA','animation','Song','{"audioFileName":"A1.mp3","frames":[{"id":"f1"}]}'),
 ('a2','gA','animation','Song','{"round":2,"frames":[{"id":"f2"}]}'),
 ('a3','gA','animation','Song','{"round":3,"frames":[{"id":"f3"}]}'),
 ('spA','gA','animation','Special','{"round":4,"specialEpoch":0,"frames":[{"id":"sA1"},{"id":"sA2"}],"frameBackups":[{"id":"bk"}]}'),
 ('prA','gA','animation','Practice','{"round":5,"transitions":[{"id":"t1"}]}'),
 ('tmA','gA','animation','Timed','{"round":6,"logbook":[{"id":"l1"}]}'),
 ('b1','gB','animation','Song','{"audioFileName":"B1.mp3","frames":[{"id":"g1"}]}'),
 ('spB','gB','animation','Special','{"round":4,"frames":[{"id":"sB1"}]}'),
 ('prB','gB','animation','Practice','{"round":5}');
insert into app_settings(key,value) values
 ('special_round_unlocked','true'::jsonb),
 ('special_round_duration_min','20'::jsonb),
 ('special_round_run_started', to_jsonb(1700000000000::bigint)),
 ('special_round_song','{"fileName":"event.mp3","analysis":{"bpm":100}}'::jsonb),
 ('special_round_test','{"active":true,"started_at":1700000001000}'::jsonb);

create temp table snap as select id, parent_id, type, name, locked, data from nodes;
grant all on snap to public;
create temp table snapset as select key, value from app_settings;
grant all on snapset to public;

create or replace function pg_temp.now_ms() returns bigint language sql as
  $$ select floor(extract(epoch from clock_timestamp()) * 1000)::bigint $$;
grant execute on function pg_temp.now_ms() to public;

-- ============ REGULAR USER ============
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);

-- 1. regular users cannot schedule or start a new event
select pg_temp.expect_fail($$select special_round_schedule_set(pg_temp.now_ms() + 86400000)$$, 'not allowed');
select pg_temp.expect_fail($$select special_round_new_event('NEW EVENT')$$, 'not allowed');
-- they cannot read or write the settings table directly either
select pg_temp.expect_fail($$select * from app_settings$$, 'permission denied');
select pg_temp.expect_fail($$update app_settings set value = '1'::jsonb$$, 'permission denied');

-- ============ DEVELOPER: schedule ============
select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 2. invalid targets are refused
select pg_temp.expect_fail($$select special_round_schedule_set(null)$$, 'invalid schedule');
select pg_temp.expect_fail($$select special_round_schedule_set(-5)$$, 'invalid schedule');
select pg_temp.expect_fail($$select special_round_schedule_set(32503680000000)$$, 'invalid schedule');

-- 3. before any schedule: no date, and the previous (unlocked) state is as it was
select pg_temp.assert((special_round_status()->>'deadline_ms') is null, 'deadline should start empty');
select pg_temp.assert((special_round_status()->>'schedule_version')::int = 0, 'version should start at 0');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = true, 'old unlock should be untouched by the migration');

-- 4. a future schedule is stored AND locks the round again (even though it was unlocked)
select set_config('t.future1', (pg_temp.now_ms() + 5*86400000)::text, false);
select pg_temp.assert(
  special_round_schedule_set(current_setting('t.future1')::bigint, 0)->>'state' = 'countdown', 'future schedule must be a countdown');
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint = current_setting('t.future1')::bigint, 'deadline not stored');
select pg_temp.assert((special_round_status()->>'schedule_version')::int = 1, 'version should be 1');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'saving a schedule must lock the round');
select pg_temp.assert((special_round_status()->>'run_started_at') is null, 'a locked round has no run start');

-- 5. a regular user (another device) sees the very same schedule and lock state
select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint = current_setting('t.future1')::bigint, 'other device sees another deadline');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'other device sees it unlocked');
select pg_temp.assert((special_round_status()->>'test') is null, 'regular users must never be sent the test run');
select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 6. saving a schedule preserved all saved work and every other setting
reset role;
select pg_temp.assert(not exists (
  (select id,parent_id,type,name,locked,data from nodes except select * from snap)
  union all
  (select * from snap except select id,parent_id,type,name,locked,data from nodes)), 'a schedule change touched node rows');
select pg_temp.assert((select value from app_settings where key='special_round_song') = (select value from snapset where key='special_round_song'), 'song changed');
select pg_temp.assert((select value from app_settings where key='special_round_duration_min') = '20'::jsonb, 'duration changed');
select pg_temp.assert((select value from app_settings where key='special_round_test') = (select value from snapset where key='special_round_test'), 'test run changed');
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 7. move it later, then earlier: the deadline follows the latest save
select set_config('t.later', (pg_temp.now_ms() + 9*86400000)::text, false);
select special_round_schedule_set(current_setting('t.later')::bigint, 1);
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint = current_setting('t.later')::bigint, 'later not applied');
select set_config('t.earlier', (pg_temp.now_ms() + 2*3600000)::text, false);
select special_round_schedule_set(current_setting('t.earlier')::bigint, 2);
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint = current_setting('t.earlier')::bigint, 'earlier not applied');
select pg_temp.assert((special_round_status()->>'schedule_version')::int = 3, 'version should count saves');

-- 8. two developers: a stale editor is refused, nothing is overwritten
select pg_temp.expect_fail($$select special_round_schedule_set(pg_temp.now_ms() + 100000000, 1)$$, 'schedule_conflict');
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint = current_setting('t.earlier')::bigint, 'a refused save changed the deadline');

-- 9. a developer can still unlock EARLY, before the countdown ends (groups practise)
select special_round_set(true);
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = true, 'early unlock should work');
select pg_temp.assert((special_round_status()->>'run_started_at') is not null, 'early unlock should start the timer');

-- 10. rescheduling after an official unlock returns the event to locked
select special_round_schedule_set(current_setting('t.later')::bigint, 3);
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'reschedule after unlock must lock again');

-- 11. a date that has already passed: countdown over at once, still NOT unlocked
select pg_temp.assert(
  special_round_schedule_set(pg_temp.now_ms() - 3600000, 4)->>'state' = 'waiting', 'past schedule must be waiting');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'a past schedule must not unlock');
select pg_temp.assert((special_round_status()->>'deadline_ms')::bigint < (special_round_status()->>'now_ms')::bigint, 'past deadline should be behind the server clock');

-- 12. existing official unlock still works afterwards (system confirmation intact)
select special_round_set(true);
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = true, 'official unlock broken');
-- ...and rescheduling to the future after completion goes back to the countdown
select special_round_schedule_set(current_setting('t.later')::bigint, 5);
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'reschedule after completion must lock');

-- 12b. clearing the date: back to "no date", locked, nothing erased
select pg_temp.expect_fail($$select special_round_schedule_clear(1)$$, 'schedule_conflict'); -- stale editor refused
select special_round_set(true);
select pg_temp.assert(special_round_schedule_clear(6)->>'state' = 'none', 'clear should report no date');
select pg_temp.assert((special_round_status()->>'deadline_ms') is null, 'deadline survived clear');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'clearing the date must lock the round');
select pg_temp.assert((special_round_status()->>'schedule_version')::int = 7, 'version keeps counting after a clear');
reset role;
select pg_temp.assert(not exists (
  (select id,parent_id,type,name,locked,data from nodes except select * from snap)
  union all
  (select * from snap except select id,parent_id,type,name,locked,data from nodes)), 'clearing the date touched node rows');
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.expect_fail($$select special_round_schedule_clear()$$, 'not allowed');
select pg_temp.assert((special_round_status()->>'deadline_ms') is null, 'other device should see no date');
select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);
-- a date can be set again afterwards
select pg_temp.assert(special_round_schedule_set(current_setting('t.later')::bigint, 7)->>'state' = 'countdown', 'cannot set a date after a clear');
select special_round_schedule_clear();

-- ============ DEVELOPER: new event ============
reset role;
create temp table pre as select id, parent_id, type, name, locked, data from nodes where type <> 'animation' or coalesce(data->>'round', '') <> '4';
grant all on pre to public;
select set_config('t.event_before', coalesce((select value #>> '{}' from app_settings where key='special_round_event_id'), ''), false);
select set_config('t.epoch_before', coalesce((select (value)::text from app_settings where key='special_round_epoch'), '0'), false);
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 13. needs the exact confirmation text
select pg_temp.expect_fail($$select special_round_new_event(null)$$, 'confirmation required');
select pg_temp.expect_fail($$select special_round_new_event('yes')$$, 'confirmation required');
reset role;
select pg_temp.assert((select count(*) from nodes where data->>'round' = '4') = 2, 'a refused new event deleted something');
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 14. a failure part-way leaves NOTHING half cleared (everything rolls back)
reset role;
create function pg_temp.boom() returns trigger language plpgsql as $$ begin raise exception 'simulated failure'; end $$;
create trigger boom before insert or update on app_settings
  for each row when (new.key = 'special_round_event_id') execute function pg_temp.boom();
create temp table before_fail as select key, value from app_settings;
grant all on before_fail to public;
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);
select pg_temp.expect_fail($$select special_round_new_event('NEW EVENT')$$, 'simulated failure');
reset role;
select pg_temp.assert((select count(*) from nodes where data->>'round' = '4') = 2, 'failed reset left Special Round slots deleted');
select pg_temp.assert(not exists (
  (select key,value from app_settings except select * from before_fail)
  union all (select * from before_fail except select key,value from app_settings)), 'failed reset left settings half changed');
drop trigger boom on app_settings;
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);

-- 15. the real thing
select pg_temp.assert((special_round_new_event('NEW EVENT')->>'deleted_slots')::int = 2, 'should delete both groups Special Round slots');
reset role;
select pg_temp.assert(not exists (select 1 from nodes where type='animation' and data->>'round' = '4'), 'Special Round slots remain');
-- only Special Round slots went: every other node (rounds 1-3, Practice, Timed mode, groups) is byte-identical
select pg_temp.assert(not exists (
  (select id,parent_id,type,name,locked,data from nodes except select * from pre)
  union all (select * from pre except select id,parent_id,type,name,locked,data from nodes)), 'new event touched unrelated nodes');
select pg_temp.assert((select count(*) from nodes) = (select count(*) from pre), 'node count off');
-- settings: locked, no run, no schedule, test off; song and duration kept
select pg_temp.assert((select value from app_settings where key='special_round_unlocked') = 'false'::jsonb, 'new event left it unlocked');
select pg_temp.assert(not exists (select 1 from app_settings where key in ('special_round_run_started','special_round_schedule')), 'run start or schedule survived');
select pg_temp.assert((select value->>'active' from app_settings where key='special_round_test') = 'false', 'test run survived');
select pg_temp.assert((select value from app_settings where key='special_round_song') = (select value from snapset where key='special_round_song'), 'the song must be kept');
select pg_temp.assert((select value from app_settings where key='special_round_duration_min') = '20'::jsonb, 'duration must be kept');
-- a fresh identity
select pg_temp.assert((select value #>> '{}' from app_settings where key='special_round_event_id') <> current_setting('t.event_before'), 'event id not renewed');
select pg_temp.assert((select (value)::text::int from app_settings where key='special_round_epoch') = current_setting('t.epoch_before')::int + 1, 'epoch not bumped');
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.assert((special_round_status()->>'deadline_ms') is null, 'no date after a new event');
select pg_temp.assert((special_round_status()->>'schedule_version')::int = 0, 'version should reset');
select pg_temp.assert((special_round_status()->>'unlocked')::boolean = false, 'locked after new event');

-- 16. after a new event a developer can schedule again from scratch
select set_config('request.uid','00000000-0000-0000-0000-0000000000aa',false);
select pg_temp.assert(special_round_schedule_set(pg_temp.now_ms() + 86400000, 0)->>'state' = 'countdown', 'cannot schedule after a new event');

select 'ALL SPECIAL ROUND SCHEDULE TESTS PASSED' as result;
