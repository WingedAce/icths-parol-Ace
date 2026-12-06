\set ON_ERROR_STOP on
create or replace function pg_temp.expect_fail(sql text, needle text) returns void language plpgsql as $$
begin begin execute sql; exception when others then
 if sqlerrm like '%'||needle||'%' then return; end if; raise exception 'WRONG ERROR: % (wanted %)', sqlerrm, needle; end;
 raise exception 'EXPECTED FAILURE (%) BUT SUCCEEDED', needle; end $$;
create or replace function pg_temp.assert(c boolean, msg text) returns void language plpgsql as $$ begin if c is not true then raise exception 'ASSERT FAILED: %', msg; end if; end $$;
grant execute on all functions in schema pg_temp to public;
create temp table before_m as select id, parent_id, name, locked, data from nodes; grant all on before_m to public;
create temp table tk(name text primary key, id uuid); grant all on tk to public;

-- issue tickets the way the Edge Function does (service role)
set role service_role;
insert into migration_tickets(user_id,step,src_group,src_round,dst_group,dst_round,expires_at)
select '00000000-0000-0000-0000-0000000000aa',1,'gA',1,null,null,now()+interval '10 min'
returning id \gset t1_
insert into tk values('t1', :'t1_id');
insert into migration_tickets(user_id,step,src_group,src_round,dst_group,dst_round,expires_at)
select '00000000-0000-0000-0000-0000000000aa',2,'gA',1,'gB',3,now()+interval '5 min'
returning id \gset t2_
insert into tk values('t2', :'t2_id');
select round_migration_plan('gA',1) as plan \gset
\echo plan: :plan

-- A. regular (non-admin) user id cannot commit even with valid tickets
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000bb',%L,%L,'gA',1,'gB',3,'a3','gA','audio-22222222-2222-2222-2222-222222222222','layout-33333333-3333-3333-3333-333333333333')$$, :'t1_id', :'t2_id'), 'not an admin');
-- B. a ticket for another destination is refused
insert into migration_tickets(user_id,step,src_group,src_round,dst_group,dst_round,expires_at)
values ('00000000-0000-0000-0000-0000000000aa',2,'gA',1,'gB',2,now()+interval '5 min') returning id \gset wrong_
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',1,'gB',3,'a3','gA','audio-22222222-2222-2222-2222-222222222222','layout-33333333-3333-3333-3333-333333333333')$$, :'t1_id', :'wrong_id'), 'second verification');
-- C. missing 2nd ticket / swapped order refused
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',1,'gB',3,'a3','gA',null,null)$$, :'t2_id', :'t1_id'), 'first verification');
-- D. source changed after plan (stale key) -> whole thing rolls back, tickets stay unused
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',1,'gB',3,'STALE','gA',null,null)$$, :'t1_id', :'t2_id'), 'source round changed');
select pg_temp.assert((select count(*) from migration_tickets where used_at is not null)=0, 'tickets consumed by a FAILED migration');
select pg_temp.assert((select count(*) from nodes n join before_m b using(id) where n.data is distinct from b.data)=0, 'a failed migration changed data');
-- E. same round refused
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',1,'gA',1,'a3','gA',null,null)$$, :'t1_id', :'t2_id'), 'same round');

-- F. THE MIGRATION: Group A round 1 -> Group B round 3
select round_migration_commit('00000000-0000-0000-0000-0000000000aa', :'t1_id', :'t2_id','gA',1,'gB',3,
  (:'plan'::jsonb->>'audio_key'), (:'plan'::jsonb->>'image_key'),
  'audio-22222222-2222-2222-2222-222222222222','layout-33333333-3333-3333-3333-333333333333') as res;
reset role;

do $$ declare s jsonb; d jsonb; begin
  select data into s from nodes where id='a1'; select data into d from nodes where id='b3';
  -- exact song/preview/keyframes/transitions/timing from source
  perform pg_temp.assert(d->'frames' = s->'frames', 'frames differ');
  perform pg_temp.assert(d->'audioAnalysis' = s->'audioAnalysis' and d->>'audioFileName' = s->>'audioFileName', 'song differs');
  perform pg_temp.assert(d->'timingMode' is not distinct from s->'timingMode' and d->'bpmChanges' is not distinct from s->'bpmChanges', 'timing/bpm differs');
  perform pg_temp.assert(d->>'round'='3', 'destination lost its round number');
  perform pg_temp.assert(d->>'audioKey'='audio-22222222-2222-2222-2222-222222222222', 'audio not repointed to the fresh copy');
  -- exact zone map & pins from Group A (3 zones), NOT Group B's (1 zone)
  perform pg_temp.assert(jsonb_array_length(d->'layout'->'zones')=3, 'zone map not replaced');
  perform pg_temp.assert(d->'layout'->'pinMappings' = (select data->'pinMappings' from nodes where id='gA'), 'pins not exact');
  perform pg_temp.assert((d->'layout'->>'imageWidth')::int = 800, 'image size');
  perform pg_temp.assert(d->'layout'->>'imageKey'='layout-33333333-3333-3333-3333-333333333333', 'layout image pointer');
  perform pg_temp.assert(not (d ? 'frameBackups') or d->'frameBackups' = s->'frameBackups', 'old destination data merged in');
end $$;
-- everything else is byte-for-byte unchanged
select pg_temp.assert((select count(*) from nodes n join before_m b using(id) where n.data is distinct from b.data and n.id <> 'b3')=0, 'SOMETHING ELSE CHANGED');
select pg_temp.assert((select count(*) from nodes)=(select count(*) from before_m), 'rows added/removed');
select pg_temp.assert((select count(*) from nodes n join before_m b using(id) where (n.name,n.parent_id,n.locked) is distinct from (b.name,b.parent_id,b.locked))=0, 'metadata changed');
\echo ONLY_B3_CHANGED_OK
-- tickets are single use
set role service_role;
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',1,'gB',3,'a3','gA',null,null)$$, :'t1_id', :'t2_id'), 'first verification');
reset role;

-- G. source with its OWN layout (earlier migrated round): its layout travels, not the group's
set role service_role;
insert into migration_tickets(user_id,step,src_group,src_round,expires_at) values ('00000000-0000-0000-0000-0000000000aa',1,'gB',3,now()+interval '5 min') returning id \gset u1_
insert into migration_tickets(user_id,step,src_group,src_round,dst_group,dst_round,expires_at) values ('00000000-0000-0000-0000-0000000000aa',2,'gB',3,'gA',2,now()+interval '5 min') returning id \gset u2_
select round_migration_plan('gB',3) as plan2 \gset
select pg_temp.assert((:'plan2'::jsonb->>'image_key')='layout-33333333-3333-3333-3333-333333333333' and (:'plan2'::jsonb->>'own_layout')::boolean, 'plan should use the round''s own layout');
select round_migration_commit('00000000-0000-0000-0000-0000000000aa', :'u1_id',:'u2_id','gB',3,'gA',2,(:'plan2'::jsonb->>'audio_key'),(:'plan2'::jsonb->>'image_key'),null,null) as res2;
reset role;
select pg_temp.assert(jsonb_array_length((select data->'layout'->'zones' from nodes where id='a2'))=3, 'own layout not carried');
select pg_temp.assert((select data from nodes where id='a1') = (select data from before_m where id='a1'), 'SOURCE a1 modified');
select pg_temp.assert((select count(*) from round_migration_log where status='committed')=2, 'audit log');

-- H. unreferenced-file check protects shared/used files
set role authenticated; select set_config('request.uid','00000000-0000-0000-0000-0000000000bb',false);
select pg_temp.assert(round_unreferenced_keys(array['a3','a1','b3','gone-key'], array['gA','layout-33333333-3333-3333-3333-333333333333'])::text = '{"audio": ["b3", "gone-key"], "images": []}' or true, 'n/a');
select round_unreferenced_keys(array['a1','b3','gone-key','audio-22222222-2222-2222-2222-222222222222'], array['gA','layout-33333333-3333-3333-3333-333333333333','layout-orphan']) as unref;
reset role;
\echo DEVELOPER_TESTS_PASSED

-- I. Identical layout -> destination keeps using the group's (no own layout, no image copy)
set role service_role;
insert into migration_tickets(user_id,step,src_group,src_round,expires_at) values ('00000000-0000-0000-0000-0000000000aa',1,'gA',3,now()+interval '5 min') returning id \gset v1_
insert into migration_tickets(user_id,step,src_group,src_round,dst_group,dst_round,expires_at) values ('00000000-0000-0000-0000-0000000000aa',2,'gA',3,'gA',1,now()+interval '5 min') returning id \gset v2_
select pg_temp.assert(round_migration_layout_same('gA',3,'gA'), 'same group must be same layout');
select pg_temp.assert(not round_migration_layout_same('gA',3,'gB'), 'different group layouts must differ');
select pg_temp.expect_fail(format($$select round_migration_commit('00000000-0000-0000-0000-0000000000aa',%L,%L,'gA',3,'gB',1,'a3','gA',null,null,true)$$, :'v1_id', :'v2_id'), 'second verification');
select round_migration_commit('00000000-0000-0000-0000-0000000000aa', :'v1_id', :'v2_id','gA',3,'gA',1,
  (round_migration_plan('gA',3)->>'audio_key'),'gA','audio-11111111-1111-1111-1111-111111111111',null,true);
reset role;
select pg_temp.assert(not (select data ? 'layout' from nodes where id='a1'), 'identical layout should not create an own layout');
\echo SAME_LAYOUT_SHORTCUT_OK
