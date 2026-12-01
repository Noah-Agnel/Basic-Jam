-- Basic Jam: run this once in Supabase → SQL Editor → New query → Run.

-- 1. One row holds the whole room state (queue, current song, play/pause, position).
create table if not exists public.jam_state (
  id         int primary key,
  version    bigint      not null default 0,
  state      jsonb       not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.jam_state (id, version, state)
values (1, 0, '{"queue": [], "currentIndex": -1, "playing": false, "position": 0, "refTime": 0}')
on conflict (id) do nothing;

-- 2. Security: anyone with the site can read and update the single room row, nothing else.
-- Newer Supabase projects don't give the website access to new tables automatically.
grant select, update on public.jam_state to anon, authenticated;

alter table public.jam_state enable row level security;

drop policy if exists "jam read" on public.jam_state;
create policy "jam read" on public.jam_state
  for select to anon, authenticated using (true);

drop policy if exists "jam update" on public.jam_state;
create policy "jam update" on public.jam_state
  for update to anon, authenticated using (id = 1) with check (id = 1);

-- 3. Live updates: push every change to all connected phones.
do $$
begin
  alter publication supabase_realtime add table public.jam_state;
exception when duplicate_object then null;
end $$;

-- 4. Server clock, so all phones agree on "now" even if their clocks differ.
create or replace function public.server_now_ms()
returns bigint
language sql
volatile
as $$ select (extract(epoch from clock_timestamp()) * 1000)::bigint $$;

grant execute on function public.server_now_ms() to anon, authenticated;

-- To reset the room (empty queue), run:
-- update public.jam_state set version = version + 1,
--   state = '{"queue": [], "currentIndex": -1, "playing": false, "position": 0, "refTime": 0}' where id = 1;
