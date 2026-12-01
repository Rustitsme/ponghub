begin;

create table if not exists public.telegram_broadcasts (
  id uuid primary key,
  created_at timestamptz not null default now(),
  result jsonb
);
create table if not exists public.telegram_broadcast_opt_outs (
  telegram_id bigint primary key
);
alter table public.telegram_broadcasts enable row level security;
alter table public.telegram_broadcast_opt_outs enable row level security;
revoke all on public.telegram_broadcasts, public.telegram_broadcast_opt_outs from public, anon, authenticated;
grant select, insert, update on public.telegram_broadcasts to service_role;
grant select, insert, update on public.telegram_broadcast_opt_outs to service_role;

-- Resolve the verified production profile once. Runtime authorization uses IDs.
insert into public.app_secrets (key, value)
select 'tg_broadcast_owner',
       jsonb_build_object('user_id', id, 'telegram_id', telegram_id::text)::text
from public.profiles
where is_founder and lower(telegram_username) = 'rustitsme' and telegram_id is not null
on conflict (key) do nothing;

commit;
