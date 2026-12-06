-- ROUND EXCHANGE + DEVELOPER CROSS-GROUP ROUND MIGRATION
-- Run this ONCE in Supabase -> SQL Editor (running it again is safe).
--
-- It only ADDS tables and functions. It does not change, delete or reset any
-- existing table, policy, storage bucket, function or row.
--
-- What a "round" is here: the group's "animation" node whose data.round is 1,
-- 2 or 3 (missing = 1). Everything round-specific (song analysis, keyframes,
-- transitions, preview timing, keyframe backups ...) lives in that node's
-- data. Two optional pointers are new:
--   data.audioKey      where this round's mp3 is in the "audio" bucket
--                      (missing = the node's own id, so old rounds still work)
--   data.layout        this round's OWN zone map / pins / drawing. Missing =
--                      the round uses the group's layout, exactly as before.
--                      { zones, pinMappings, tricolorGroups, lostZonePins,
--                        imageWidth, imageHeight, imageKey }
--
-- Rounds 4 (Special Round), 5 (Practice) and 6 (Timed mode) are never touched.

-- =====================================================================
-- 1. Color-lock proof for round exchange
-- =====================================================================
-- color_lock_check() already counts wrong guesses and applies the 24 h
-- lockout. It does not leave proof that a person got it right, so the server
-- could not tell. This wrapper calls the SAME function (same counter, same
-- lockout) and, on success only, records a short single-use grant.
create table if not exists public.color_lock_grants (
  user_id    uuid not null,
  group_id   text not null,
  expires_at timestamptz not null,
  primary key (user_id, group_id)
);
alter table public.color_lock_grants enable row level security;
revoke all on public.color_lock_grants from public, anon, authenticated;

create or replace function public.color_lock_verify_for_exchange(p_group_id text, p_combo text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res jsonb;
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  res := public.color_lock_check(p_group_id, p_combo);
  if coalesce((res ->> 'ok')::boolean, false) then
    insert into public.color_lock_grants (user_id, group_id, expires_at)
    values (auth.uid(), p_group_id, clock_timestamp() + interval '10 minutes')
    on conflict (user_id, group_id)
      do update set expires_at = excluded.expires_at;
  end if;
  return res;
end;
$$;

-- =====================================================================
-- 2. Small internal helpers
-- =====================================================================
create or replace function public._round_of(n public.nodes)
returns int language sql immutable as $$
  select coalesce((n.data ->> 'round')::int, 1)
$$;

-- Where this round's mp3 is stored.
create or replace function public._round_audio_key(n public.nodes)
returns text language sql immutable as $$
  select coalesce(nullif(n.data ->> 'audioKey', ''), n.id)
$$;

-- Writes a node's data (and the change stamp, when the column exists, so
-- other devices notice the change).
create or replace function public._round_set_data(p_id text, p_data jsonb)
returns void
language plpgsql
set search_path = public
as $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'nodes' and column_name = 'updated_at'
  ) then
    update public.nodes set data = p_data, updated_at = clock_timestamp() where id = p_id;
  else
    update public.nodes set data = p_data where id = p_id;
  end if;
end;
$$;

-- Finds (and row-locks) a group's round slot; creates an empty one if missing.
create or replace function public._round_lock_or_create(p_group text, p_round int, p_create boolean)
returns public.nodes
language plpgsql
set search_path = public
as $$
declare
  n public.nodes;
begin
  select * into n from public.nodes
   where parent_id = p_group and type = 'animation'
     and coalesce((data ->> 'round')::int, 1) = p_round
   order by created_at, id
   limit 1
   for update;
  if found then
    return n;
  end if;
  if not p_create then
    return null;
  end if;
  insert into public.nodes (id, parent_id, type, name, locked, data)
  values (
    'round-' || replace(gen_random_uuid()::text, '-', ''),
    p_group, 'animation', 'Song', false,
    case when p_round = 1 then '{}'::jsonb else jsonb_build_object('round', p_round) end
  )
  returning * into n;
  return n;
end;
$$;

-- Keeps data.round of the receiving slot exactly as it was.
create or replace function public._round_keep_round(p_slot public.nodes, p_new jsonb)
returns jsonb language sql immutable as $$
  select (p_new - 'round') ||
         case when p_slot.data ? 'round'
              then jsonb_build_object('round', p_slot.data -> 'round')
              else '{}'::jsonb end
$$;

-- A round's effective layout: its own, or else its group's.
create or replace function public._round_effective_layout(gdata jsonb, rdata jsonb)
returns jsonb language sql immutable as $$
  select (case when rdata ? 'layout' then rdata -> 'layout'
          else jsonb_strip_nulls(jsonb_build_object(
            'zones', gdata -> 'zones',
            'pinMappings', gdata -> 'pinMappings',
            'tricolorGroups', gdata -> 'tricolorGroups',
            'lostZonePins', gdata -> 'lostZonePins',
            'imageWidth', gdata -> 'imageWidth',
            'imageHeight', gdata -> 'imageHeight')) end) - 'imageKey'
$$;

-- True when the source round's layout (zones, pins, sizes) already equals the
-- destination group's layout, so the destination round needs no layout of its own.
create or replace function public.round_migration_layout_same(p_src_group text, p_src_round int, p_dst_group text)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare sg public.nodes; dg public.nodes; s public.nodes;
begin
  select * into sg from public.nodes where id = p_src_group and type = 'group';
  select * into dg from public.nodes where id = p_dst_group and type = 'group';
  select * into s from public.nodes where parent_id = p_src_group and type = 'animation'
     and coalesce((data ->> 'round')::int, 1) = p_src_round order by created_at, id limit 1;
  if sg.id is null or dg.id is null or s.id is null then return false; end if;
  -- the destination group's own layout, whatever any single round overrides
  return public._round_effective_layout(sg.data, s.data)
       = public._round_effective_layout(dg.data, '{}'::jsonb);
end;
$$;

-- Storage keys from a list that no round, group or slot points at any more.
-- Used before deleting a file, so a file two rounds share is never removed.
create or replace function public.round_unreferenced_keys(p_audio text[], p_images text[])
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  a text[] := '{}';
  i text[] := '{}';
  k text;
begin
  if auth.uid() is null and current_user not in ('service_role', 'postgres') then
    raise exception 'not allowed';
  end if;
  foreach k in array coalesce(p_audio, '{}') loop
    if not exists (
      select 1 from public.nodes n
       where n.data ->> 'audioKey' = k
          or (n.id = k and coalesce(n.data ->> 'audioKey', '') = '')
    ) then a := a || k; end if;
  end loop;
  foreach k in array coalesce(p_images, '{}') loop
    if not exists (
      select 1 from public.nodes n
       where n.data -> 'layout' ->> 'imageKey' = k or n.id = k
    ) then i := i || k; end if;
  end loop;
  return jsonb_build_object('audio', to_jsonb(a), 'images', to_jsonb(i));
end;
$$;

-- =====================================================================
-- 3. Regular users: transfer / swap inside ONE group
-- =====================================================================
-- Moves song, preview settings, keyframes, transitions and the other
-- round-specific data. The group's zone map, pins and drawing are shared by
-- the whole group, so they are not touched. All or nothing.
--   transfer: destination is replaced by the source (source stays).
--             p_new_audio_key: the browser first copies the source mp3 to
--             this fresh key, so the two rounds never share one file.
--   swap:     the two rounds trade everything. Only pointers move; no file
--             is copied or deleted.
create or replace function public.round_exchange(
  p_group_id text,
  p_src int,
  p_dst int,
  p_mode text,
  p_new_audio_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid     uuid := auth.uid();
  g       public.nodes;
  s       public.nodes;
  d       public.nodes;
  n       int;
  sdata   jsonb;
  ddata   jsonb;
  s_key   text;
  d_key   text;
  s_has   boolean;
  d_has   boolean;
  old_audio text[] := '{}';
  old_img   text[] := '{}';
begin
  if uid is null then raise exception 'not signed in'; end if;
  if p_mode not in ('transfer', 'swap') then raise exception 'bad mode'; end if;
  if p_src not between 1 and 3 or p_dst not between 1 and 3 or p_src = p_dst then
    raise exception 'bad rounds';
  end if;
  if p_new_audio_key is not null and p_new_audio_key !~ '^audio-[0-9a-f-]{36}$' then
    raise exception 'bad audio key';
  end if;

  select * into g from public.nodes where id = p_group_id and type = 'group' for share;
  if not found then raise exception 'group not found'; end if;
  if g.locked and not public.is_admin() then raise exception 'this design is locked'; end if;

  -- The group's color lock must have been solved just now (single use).
  if exists (select 1 from public.color_locks where group_id = p_group_id) then
    with del as (
      delete from public.color_lock_grants
       where user_id = uid and group_id = p_group_id
         and expires_at > clock_timestamp()
      returning 1
    )
    select count(*) into n from del;
    if n = 0 then raise exception 'color lock not verified'; end if;
  end if;

  -- Lock lower round first so two people can never deadlock each other.
  if p_src < p_dst then
    s := public._round_lock_or_create(p_group_id, p_src, p_mode = 'swap');
    d := public._round_lock_or_create(p_group_id, p_dst, true);
  else
    d := public._round_lock_or_create(p_group_id, p_dst, true);
    s := public._round_lock_or_create(p_group_id, p_src, p_mode = 'swap');
  end if;
  if s is null then raise exception 'the source round is empty'; end if;

  s_key := public._round_audio_key(s);
  d_key := public._round_audio_key(d);
  s_has := (s.data ? 'audioAnalysis') or (s.data ? 'audioFileName');
  d_has := (d.data ? 'audioAnalysis') or (d.data ? 'audioFileName');

  if p_mode = 'transfer' then
    sdata := s.data - 'round';
    if s_has then
      if p_new_audio_key is null then raise exception 'audio copy missing'; end if;
      sdata := sdata || jsonb_build_object('audioKey', p_new_audio_key);
    else
      -- no song: a fresh, unused file key so a later upload can never land on
      -- a file some other round still points at
      sdata := (sdata - 'audioKey') || jsonb_build_object('audioKey', 'audio-' || gen_random_uuid()::text);
    end if;
    ddata := public._round_keep_round(d, sdata);
    perform public._round_set_data(d.id, ddata);

    if d_has or d.data ? 'audioKey' then old_audio := array[d_key]; end if;
    if d.data -> 'layout' ->> 'imageKey' is not null then
      old_img := array[d.data -> 'layout' ->> 'imageKey'];
    end if;
  else
    -- Make each song's file location explicit, then trade the whole payload.
    sdata := s.data - 'round';
    ddata := d.data - 'round';
    if s_has then sdata := sdata || jsonb_build_object('audioKey', s_key); else sdata := (sdata - 'audioKey') || jsonb_build_object('audioKey', 'audio-' || gen_random_uuid()::text); end if;
    if d_has then ddata := ddata || jsonb_build_object('audioKey', d_key); else ddata := (ddata - 'audioKey') || jsonb_build_object('audioKey', 'audio-' || gen_random_uuid()::text); end if;
    perform public._round_set_data(s.id, public._round_keep_round(s, ddata));
    perform public._round_set_data(d.id, public._round_keep_round(d, sdata));
  end if;

  return jsonb_build_object(
    'ok', true, 'mode', p_mode,
    'stale_audio', to_jsonb(old_audio), 'stale_images', to_jsonb(old_img)
  );
end;
$$;

-- =====================================================================
-- 4. Developers: cross-group round migration
-- =====================================================================
-- Two single-use tickets, one per email+password check. They are issued ONLY
-- by the migrate-round Edge Function (service role) after it has verified the
-- password with Supabase Auth. No password is ever stored here.
create table if not exists public.migration_tickets (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null,
  step       int  not null check (step in (1, 2)),
  src_group  text not null,
  src_round  int  not null check (src_round between 1 and 3),
  dst_group  text,
  dst_round  int  check (dst_round between 1 and 3),
  expires_at timestamptz not null,
  used_at    timestamptz,
  created_at timestamptz not null default clock_timestamp()
);
alter table public.migration_tickets enable row level security;
revoke all on public.migration_tickets from public, anon, authenticated;

-- A record of every attempt (who, what, outcome). Never holds secrets.
create table if not exists public.round_migration_log (
  id         bigint generated always as identity primary key,
  user_id    uuid,
  src_group  text not null,
  src_round  int  not null,
  dst_group  text not null,
  dst_round  int  not null,
  status     text not null check (status in ('committed', 'failed')),
  detail     text,
  created_at timestamptz not null default clock_timestamp()
);
alter table public.round_migration_log enable row level security;
revoke all on public.round_migration_log from public, anon, authenticated;

-- What the Edge Function must copy in Storage before committing.
create or replace function public.round_migration_plan(p_src_group text, p_src_round int)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  g public.nodes;
  s public.nodes;
  a_key text;
  i_key text;
begin
  select * into g from public.nodes where id = p_src_group and type = 'group';
  if not found then raise exception 'source group not found'; end if;
  select * into s from public.nodes
   where parent_id = p_src_group and type = 'animation'
     and coalesce((data ->> 'round')::int, 1) = p_src_round
   order by created_at, id limit 1;
  if not found then raise exception 'source round is empty'; end if;

  a_key := public._round_audio_key(s);
  i_key := coalesce(nullif(s.data -> 'layout' ->> 'imageKey', ''), p_src_group);

  return jsonb_build_object(
    'source_node', s.id,
    'audio_key', a_key,
    'has_audio', exists (select 1 from storage.objects where bucket_id = 'audio' and name = a_key),
    'image_key', i_key,
    'has_image', exists (select 1 from storage.objects where bucket_id = 'drawings' and name = i_key),
    'own_layout', s.data ? 'layout',
    'zones', coalesce(jsonb_array_length(coalesce(s.data -> 'layout' -> 'zones', g.data -> 'zones')), 0),
    'pins', coalesce(jsonb_array_length(coalesce(s.data -> 'layout' -> 'pinMappings', g.data -> 'pinMappings')), 0),
    'frames', coalesce(jsonb_array_length(s.data -> 'frames'), 0),
    'song', s.data ->> 'audioFileName'
  );
end;
$$;

-- The migration itself. ONE transaction: if anything fails, nothing changes.
-- It writes exactly one row: the destination round. Source is only read.
create or replace function public.round_migration_commit(
  p_user uuid,
  p_ticket1 uuid,
  p_ticket2 uuid,
  p_src_group text,
  p_src_round int,
  p_dst_group text,
  p_dst_round int,
  p_src_audio_key text,   -- must still be what the plan said
  p_src_image_key text,   -- must still be what the plan said
  p_new_audio_key text,   -- fresh copy made by the Edge Function (or null)
  p_new_image_key text,   -- fresh copy made by the Edge Function (or null)
  p_use_group_layout boolean default false  -- layout identical to the destination group's: no own layout
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  sg public.nodes;
  dg public.nodes;
  s  public.nodes;
  d  public.nodes;
  t  public.migration_tickets;
  layout jsonb;
  sdata  jsonb;
  old_audio text;
  old_img   text;
begin
  -- Defence in depth: only a real admin, and only via the Edge Function.
  if not exists (select 1 from public.admins where user_id = p_user) then
    raise exception 'not an admin';
  end if;
  if p_src_group = p_dst_group and p_src_round = p_dst_round then
    raise exception 'source and destination are the same round';
  end if;
  if p_new_audio_key is not null and p_new_audio_key !~ '^audio-[0-9a-f-]{36}$' then
    raise exception 'bad audio key';
  end if;
  if p_new_image_key is not null and p_new_image_key !~ '^layout-[0-9a-f-]{36}$' then
    raise exception 'bad image key';
  end if;

  -- Ticket 1: first verification, bound to the source.
  select * into t from public.migration_tickets where id = p_ticket1 for update;
  if not found or t.step <> 1 or t.user_id <> p_user or t.used_at is not null
     or t.expires_at < clock_timestamp()
     or t.src_group <> p_src_group or t.src_round <> p_src_round then
    raise exception 'first verification is missing or expired';
  end if;
  update public.migration_tickets set used_at = clock_timestamp() where id = p_ticket1;

  -- Ticket 2: second verification, bound to source AND destination.
  select * into t from public.migration_tickets where id = p_ticket2 for update;
  if not found or t.step <> 2 or t.user_id <> p_user or t.used_at is not null
     or t.expires_at < clock_timestamp()
     or t.src_group <> p_src_group or t.src_round <> p_src_round
     or t.dst_group is distinct from p_dst_group or t.dst_round is distinct from p_dst_round then
    raise exception 'second verification is missing or expired';
  end if;
  update public.migration_tickets set used_at = clock_timestamp() where id = p_ticket2;

  select * into sg from public.nodes where id = p_src_group and type = 'group' for share;
  if not found then raise exception 'source group not found'; end if;
  select * into dg from public.nodes where id = p_dst_group and type = 'group' for share;
  if not found then raise exception 'destination group not found'; end if;

  -- Lock source and destination slot rows in a fixed order.
  if p_src_group < p_dst_group or (p_src_group = p_dst_group and p_src_round < p_dst_round) then
    s := public._round_lock_or_create(p_src_group, p_src_round, false);
    d := public._round_lock_or_create(p_dst_group, p_dst_round, true);
  else
    d := public._round_lock_or_create(p_dst_group, p_dst_round, true);
    s := public._round_lock_or_create(p_src_group, p_src_round, false);
  end if;
  if s is null then raise exception 'source round is empty'; end if;

  -- The files the Edge Function copied must be the ones this source uses now.
  if public._round_audio_key(s) is distinct from p_src_audio_key
     or coalesce(nullif(s.data -> 'layout' ->> 'imageKey', ''), p_src_group)
        is distinct from p_src_image_key then
    raise exception 'the source round changed while migrating; try again';
  end if;

  -- The source's layout: its own, or else the group's.
  if p_use_group_layout then
    -- Only allowed when it really is the same layout (zones, pins, sizes).
    if not public.round_migration_layout_same(p_src_group, p_src_round, p_dst_group) then
      raise exception 'layouts differ; cannot reuse the group layout';
    end if;
    layout := null;
  else
    layout := public._round_effective_layout(sg.data, s.data);
    if p_new_image_key is not null then
      layout := layout || jsonb_build_object('imageKey', p_new_image_key);
    end if;
  end if;

  sdata := s.data - 'round' - 'layout' - 'audioKey';
  if layout is not null then sdata := sdata || jsonb_build_object('layout', layout); end if;
  if p_new_audio_key is not null then
    sdata := sdata || jsonb_build_object('audioKey', p_new_audio_key);
  else
    sdata := sdata || jsonb_build_object('audioKey', 'audio-' || gen_random_uuid()::text);
  end if;

  old_audio := public._round_audio_key(d);
  old_img   := d.data -> 'layout' ->> 'imageKey';

  -- THE ONLY WRITE: the selected destination round.
  perform public._round_set_data(d.id, public._round_keep_round(d, sdata));

  insert into public.round_migration_log (user_id, src_group, src_round, dst_group, dst_round, status)
  values (p_user, p_src_group, p_src_round, p_dst_group, p_dst_round, 'committed');

  return jsonb_build_object(
    'ok', true, 'dest_node', d.id,
    'stale_audio', old_audio, 'stale_image', old_img
  );
end;
$$;

-- Failures are logged from a separate call (the failed transaction rolled back).
create or replace function public.round_migration_log_failure(
  p_user uuid, p_src_group text, p_src_round int, p_dst_group text, p_dst_round int, p_detail text
) returns void
language sql
security definer
set search_path = public
as $$
  insert into public.round_migration_log (user_id, src_group, src_round, dst_group, dst_round, status, detail)
  values (p_user, p_src_group, p_src_round, p_dst_group, p_dst_round, 'failed', left(p_detail, 500));
$$;

-- =====================================================================
-- 5. Who may call what
-- =====================================================================
revoke all on function public.color_lock_verify_for_exchange(text, text)            from public, anon;
revoke all on function public.round_exchange(text, int, int, text, text)            from public, anon;
revoke all on function public.round_unreferenced_keys(text[], text[])               from public, anon;
revoke all on function public._round_of(public.nodes)                               from public, anon, authenticated;
revoke all on function public._round_audio_key(public.nodes)                        from public, anon, authenticated;
revoke all on function public._round_set_data(text, jsonb)                          from public, anon, authenticated;
revoke all on function public._round_lock_or_create(text, int, boolean)             from public, anon, authenticated;
revoke all on function public._round_keep_round(public.nodes, jsonb)                from public, anon, authenticated;
revoke all on function public.round_migration_plan(text, int)                       from public, anon, authenticated;
revoke all on function public.round_migration_commit(uuid, uuid, uuid, text, int, text, int, text, text, text, text, boolean)
                                                                                    from public, anon, authenticated;
revoke all on function public.round_migration_log_failure(uuid, text, int, text, int, text)
                                                                                    from public, anon, authenticated;

grant execute on function public.color_lock_verify_for_exchange(text, text) to authenticated;
grant execute on function public.round_exchange(text, int, int, text, text) to authenticated;
grant execute on function public.round_unreferenced_keys(text[], text[])    to authenticated, service_role;
grant execute on function public.round_migration_layout_same(text, int, text) to service_role;
revoke all on function public.round_migration_layout_same(text, int, text) from public, anon, authenticated;
revoke all on function public._round_effective_layout(jsonb, jsonb) from public, anon, authenticated;

-- Migration functions: the Edge Function only (service role). Browsers cannot
-- call them, whatever the frontend says.
grant execute on function public.round_migration_plan(text, int) to service_role;
grant execute on function public.round_migration_commit(uuid, uuid, uuid, text, int, text, int, text, text, text, text, boolean)
  to service_role;
grant execute on function public.round_migration_log_failure(uuid, text, int, text, int, text) to service_role;
grant select, insert, update on public.migration_tickets to service_role;
