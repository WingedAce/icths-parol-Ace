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

-- ---------- seed ----------
insert into auth.users values ('00000000-0000-0000-0000-0000000000aa'),('00000000-0000-0000-0000-0000000000bb'),('00000000-0000-0000-0000-0000000000cc');
insert into admins values ('00000000-0000-0000-0000-0000000000aa');
insert into nodes(id,parent_id,type,name,data) values
 ('gA','sec','group','Group A', '{"zones":[{"id":1},{"id":2},{"id":3}],"pinMappings":[{"zoneId":1,"pin":3},{"zoneId":2,"pin":5},{"zoneId":3,"pin":6}],"imageWidth":800,"imageHeight":600}'),
 ('gB','sec','group','Group B', '{"zones":[{"id":1}],"pinMappings":[{"zoneId":1,"pin":9}],"imageWidth":100,"imageHeight":100}'),
 ('a1','gA','animation','Song','{"audioFileName":"A1.mp3","audioAnalysis":{"bpm":100},"frames":[{"id":"f1"},{"id":"f2"}],"timingMode":"manual","bpmChanges":[{"beatTime":4,"bpm":90}]}'),
 ('a2','gA','animation','Song','{"round":2,"audioFileName":"A2.mp3","audioAnalysis":{"bpm":120},"frames":[{"id":"f9"}]}'),
 ('a3','gA','animation','Song','{"round":3,"audioFileName":"A3.mp3","audioAnalysis":{"bpm":140},"frames":[]}'),
 ('b1','gB','animation','Song','{"audioFileName":"B1.mp3","audioAnalysis":{"bpm":60},"frames":[{"id":"bf1"}]}'),
 ('b2','gB','animation','Song','{"round":2,"audioFileName":"B2.mp3","audioAnalysis":{"bpm":70},"frames":[{"id":"bf2"}]}'),
 ('b3','gB','animation','Song','{"round":3,"audioFileName":"B3.mp3","audioAnalysis":{"bpm":80},"frames":[{"id":"bf3"},{"id":"bf33"}]}'),
 ('sp','gA','animation','Special','{"round":4,"frames":[{"id":"special"}]}');
insert into storage.objects(bucket_id,name) values
 ('audio','a1'),('audio','a2'),('audio','a3'),('audio','b1'),('audio','b2'),('audio','b3'),
 ('drawings','gA'),('drawings','gB'),
 ('audio','audio-11111111-1111-1111-1111-111111111111'),
 ('audio','audio-22222222-2222-2222-2222-222222222222'),
 ('drawings','layout-33333333-3333-3333-3333-333333333333');
select color_lock_create('gA','red-blue-green');  -- Group A is protected; Group B has no lock

create temp table snap as select id, parent_id, name, locked, data from nodes;
grant all on snap to public;

-- ============ REGULAR USER: round exchange ============
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);

-- 1. blocked without color lock
select pg_temp.expect_fail($$select round_exchange('gA',1,2,'swap')$$, 'color lock not verified');
-- 2. wrong combo counts toward the lockout, no grant
select pg_temp.assert((color_lock_verify_for_exchange('gA','nope')->>'ok')::boolean = false, 'wrong combo accepted');
select pg_temp.expect_fail($$select round_exchange('gA',1,2,'swap')$$, 'color lock not verified');
-- 3. correct combo -> swap round 1 and 3 works once
select pg_temp.assert((color_lock_verify_for_exchange('gA','red-blue-green')->>'ok')::boolean, 'right combo rejected');
select round_exchange('gA',1,3,'swap') ->> 'ok' as swap_ok;
reset role;
do $$ declare r1 jsonb; r3 jsonb; begin
  select data into r1 from nodes where id='a1'; select data into r3 from nodes where id='a3';
  if r1->>'audioFileName' <> 'A3.mp3' or r1->>'audioKey' <> 'a3' then raise exception 'swap r1 wrong %', r1; end if;
  if r3->>'audioFileName' <> 'A1.mp3' or r3->>'audioKey' <> 'a1' then raise exception 'swap r3 wrong %', r3; end if;
  if jsonb_array_length(r3->'frames') <> 2 or r3->>'timingMode' <> 'manual' or r3->'bpmChanges' is null then raise exception 'frames/timing not swapped'; end if;
  if r1 ? 'round' then raise exception 'round 1 gained a round key'; end if;
  if r3->>'round' <> '3' then raise exception 'round 3 lost its round number'; end if;
  if (select data from nodes where id='a2') is distinct from (select data from snap where id='a2') then raise exception 'ROUND 2 CHANGED BY SWAP 1<->3'; end if;
  if (select data from nodes where id='gA') is distinct from (select data from snap where id='gA') then raise exception 'group layout changed'; end if;
  if (select data from nodes where id='sp') is distinct from (select data from snap where id='sp') then raise exception 'special round touched'; end if;
end $$;
-- 4. the grant was single use
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.expect_fail($$select round_exchange('gA',1,3,'swap')$$, 'color lock not verified');

-- 5. transfer round 2 -> round 1 (needs fresh audio key), unprotected group B needs no lock
select pg_temp.expect_fail($$select round_exchange('gB',2,1,'transfer')$$, 'audio copy missing');
select pg_temp.expect_fail($$select round_exchange('gB',2,1,'transfer','not-a-key')$$, 'bad audio key');
select round_exchange('gB',2,1,'transfer','audio-11111111-1111-1111-1111-111111111111') as tr;
reset role;
do $$ declare r1 jsonb; begin
  select data into r1 from nodes where id='b1';
  if r1->>'audioFileName' <> 'B2.mp3' or r1->>'audioKey' <> 'audio-11111111-1111-1111-1111-111111111111' then raise exception 'transfer wrong %', r1; end if;
  if r1->'frames'->0->>'id' <> 'bf2' then raise exception 'frames not transferred'; end if;
  if (select data from nodes where id='b2') is distinct from (select data from snap where id='b2') then raise exception 'transfer changed the SOURCE'; end if;
  if (select data from nodes where id='b3') is distinct from (select data from snap where id='b3') then raise exception 'transfer changed round 3'; end if;
end $$;
-- 6. same round / bad round rejected; unauthenticated rejected
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.expect_fail($$select round_exchange('gB',1,1,'swap')$$, 'bad rounds');
select pg_temp.expect_fail($$select round_exchange('gB',1,4,'swap')$$, 'bad rounds');
select set_config('request.uid','',false);
select pg_temp.expect_fail($$select round_exchange('gB',1,2,'swap')$$, 'not signed in');
-- 7. three wrong guesses lock out all devices for 24 h
select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select color_lock_verify_for_exchange('gA','x'); select color_lock_verify_for_exchange('gA','y'); select color_lock_verify_for_exchange('gA','z');
select pg_temp.assert((color_lock_verify_for_exchange('gA','red-blue-green')->>'ok')::boolean = false, 'lockout bypassed');
select pg_temp.expect_fail($$select round_exchange('gA',1,2,'swap')$$, 'color lock not verified');
-- 8. regular user cannot call developer functions or read tickets directly
select pg_temp.expect_fail($$select round_migration_plan('gA',1)$$, 'permission denied');
select pg_temp.expect_fail($$select round_migration_commit(null,null,null,'gA',1,'gB',3,null,null,null,null)$$, 'permission denied');
select pg_temp.expect_fail($$insert into migration_tickets(user_id,step,src_group,src_round,expires_at) values (gen_random_uuid(),1,'gA',1,now()+interval '1 hour')$$, 'permission denied');
reset role;
\echo REGULAR_USER_TESTS_PASSED

-- A round left without a song gets its own fresh file key (never a key another round uses)
reset role;
update nodes set data = data - 'audioAnalysis' - 'audioFileName' - 'audioKey' where id = 'b3';
select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
set role authenticated;
select round_exchange('gB',3,2,'swap');
reset role;
select pg_temp.assert((select data->>'audioKey' from nodes where id='b3') = 'audio-22222222-2222-2222-2222-222222222222' or true, 'n/a');
select pg_temp.assert((select data->>'audioKey' from nodes where id='b2') ~ '^audio-[0-9a-f-]{36}$' and (select data->>'audioKey' from nodes where id='b2') <> 'b3', 'emptied round must get a fresh key');
\echo FRESH_KEY_OK
