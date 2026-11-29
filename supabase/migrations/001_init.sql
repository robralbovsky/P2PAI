-- p2pAI — Phase 2 initial schema for Supabase Postgres.
-- Paste into Supabase Dashboard → SQL Editor → Run (or `supabase db push`). Idempotent where cheap.
--
-- Access model
--   • The orchestrator connects with the database owner role (DATABASE_URL) and bypasses RLS.
--   • The web app uses the user's session (anon/publishable key + JWT) and is subject to RLS:
--     every user can only see and change their own rows.
--   • Secret hashes (node secrets, key/token hashes) are never readable by app users:
--     table privileges are revoked and only safe columns are granted back.
--   • Money is integer micro-cents (1 USD = 100,000,000 µ¢).

-- ─── profiles ────────────────────────────────────────────────────────────────
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text,
  display_name text,
  created_at   timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email) on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- ─── join_tokens (host enrollment, created from the Host Dashboard) ──────────
create table if not exists public.join_tokens (
  id           text primary key default gen_random_uuid()::text,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  token_hash   text not null unique,              -- sha256(raw); raw is shown once
  token_prefix text not null,                     -- non-secret, for display
  label        text not null default 'default',
  created_at   timestamptz not null default now(),
  expires_at   timestamptz,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  use_count    integer not null default 0
);
create index if not exists join_tokens_user on public.join_tokens (user_id);

-- ─── nodes (host machines) ───────────────────────────────────────────────────
create table if not exists public.nodes (
  id                text primary key,
  user_id           uuid references public.profiles (id) on delete set null,
  secret_hash       text not null,
  name              text,
  created_at        timestamptz not null default now(),
  last_seen_at      timestamptz,
  online            boolean not null default false,
  agent_version     text,
  hardware          jsonb,
  models            jsonb not null default '[]'::jsonb,
  verified          boolean not null default false,
  verified_at       timestamptz,
  quarantined       boolean not null default false,
  quarantine_reason text,
  tps               jsonb not null default '{}'::jsonb
);
create index if not exists nodes_user on public.nodes (user_id);

create table if not exists public.node_events (
  id          bigint generated always as identity primary key,
  node_id     text not null,
  type        text not null,
  detail      jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists node_events_node on public.node_events (node_id, id);

create table if not exists public.benchmarks (
  id          bigint generated always as identity primary key,
  node_id     text not null,
  model       text not null,
  passed      boolean not null,
  reason      text,
  tps         double precision,
  ttft_ms     double precision,
  ceiling_tps double precision,
  created_at  timestamptz not null default now()
);

-- ─── api_keys (buyer keys, created from the Buyer Dashboard) ─────────────────
create table if not exists public.api_keys (
  id           text primary key default gen_random_uuid()::text,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  key_hash     text not null unique,              -- sha256(raw); raw is shown once
  key_prefix   text not null,
  label        text not null default 'default',
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz,
  last_used_at timestamptz
);
create index if not exists api_keys_user on public.api_keys (user_id);

-- ─── requests (one row per buyer request) ────────────────────────────────────
create table if not exists public.requests (
  id                text primary key,
  api_key_id        text references public.api_keys (id) on delete set null,
  user_id           uuid references public.profiles (id) on delete set null,
  model             text not null,
  stream            boolean not null,
  status            text not null check (status in ('running', 'completed', 'failed', 'aborted', 'client_closed')),
  attempts          integer not null default 0,
  prompt_tokens     integer not null default 0,
  completion_tokens integer not null default 0,
  cost_microcents   bigint not null default 0,
  error             text,
  created_at        timestamptz not null default now(),
  finished_at       timestamptz
);
create index if not exists requests_user_created on public.requests (user_id, created_at desc);

-- ─── usage_ledger (one row per node attempt; source of truth for billing & payouts) ─
create table if not exists public.usage_ledger (
  id                         bigint generated always as identity primary key,
  request_id                 text not null,
  kind                       text not null check (kind in ('inference', 'benchmark')),
  status                     text not null check (status in ('completed', 'failed', 'cancelled')),
  model                      text not null,
  node_id                    text references public.nodes (id) on delete set null,
  host_user_id               uuid references public.profiles (id) on delete set null,
  api_key_id                 text references public.api_keys (id) on delete set null,
  buyer_user_id              uuid references public.profiles (id) on delete set null,
  partial                    boolean not null default false,
  reported_prompt_tokens     integer,
  reported_completion_tokens integer,
  prompt_tokens              integer not null,     -- credited (orchestrator-capped)
  completion_tokens          integer not null,     -- credited (orchestrator-capped)
  cost_microcents            bigint not null default 0,   -- charged to the buyer
  payout_microcents          bigint not null default 0,   -- owed to the host
  duration_ms                integer not null,
  tps                        double precision,
  error                      text,
  created_at                 timestamptz not null default now()
);
create index if not exists usage_request on public.usage_ledger (request_id);
create index if not exists usage_node on public.usage_ledger (node_id, created_at);
create index if not exists usage_host on public.usage_ledger (host_user_id, created_at desc);
create index if not exists usage_buyer on public.usage_ledger (buyer_user_id, created_at desc);

-- ═══ Row Level Security ══════════════════════════════════════════════════════
alter table public.profiles     enable row level security;
alter table public.join_tokens  enable row level security;
alter table public.nodes        enable row level security;
alter table public.node_events  enable row level security;
alter table public.benchmarks   enable row level security;
alter table public.api_keys     enable row level security;
alter table public.requests     enable row level security;
alter table public.usage_ledger enable row level security;

-- Supabase grants everything to anon/authenticated by default; start from nothing.
revoke all on public.profiles, public.join_tokens, public.nodes, public.node_events, public.benchmarks,
              public.api_keys, public.requests, public.usage_ledger
  from anon, authenticated;

-- profiles: read/update own
drop policy if exists profiles_own_select on public.profiles;
create policy profiles_own_select on public.profiles for select to authenticated using (id = (select auth.uid()));
drop policy if exists profiles_own_update on public.profiles;
create policy profiles_own_update on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;

-- join_tokens: own rows; may create (hash computed server-side in the web app) and revoke
drop policy if exists join_tokens_own_select on public.join_tokens;
create policy join_tokens_own_select on public.join_tokens for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists join_tokens_own_insert on public.join_tokens;
create policy join_tokens_own_insert on public.join_tokens for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists join_tokens_own_update on public.join_tokens;
create policy join_tokens_own_update on public.join_tokens for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select (id, user_id, token_prefix, label, created_at, expires_at, revoked_at, last_used_at, use_count)
  on public.join_tokens to authenticated;
grant insert (user_id, token_hash, token_prefix, label, expires_at) on public.join_tokens to authenticated;
grant update (revoked_at, label) on public.join_tokens to authenticated;

-- nodes: hosts read their own machines (never secret_hash); writes are orchestrator-only
drop policy if exists nodes_own_select on public.nodes;
create policy nodes_own_select on public.nodes for select to authenticated using (user_id = (select auth.uid()));
grant select (id, user_id, name, created_at, last_seen_at, online, agent_version, hardware, models,
              verified, verified_at, quarantined, quarantine_reason, tps)
  on public.nodes to authenticated;

-- node_events, benchmarks: operator-only (RLS on, no policies, no grants)

-- api_keys: own rows; may create (hash computed server-side) and revoke
drop policy if exists api_keys_own_select on public.api_keys;
create policy api_keys_own_select on public.api_keys for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists api_keys_own_insert on public.api_keys;
create policy api_keys_own_insert on public.api_keys for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists api_keys_own_update on public.api_keys;
create policy api_keys_own_update on public.api_keys for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select (id, user_id, key_prefix, label, created_at, revoked_at, last_used_at) on public.api_keys to authenticated;
grant insert (user_id, key_hash, key_prefix, label) on public.api_keys to authenticated;
grant update (revoked_at, label) on public.api_keys to authenticated;

-- requests: buyers read their own
drop policy if exists requests_own_select on public.requests;
create policy requests_own_select on public.requests for select to authenticated using (user_id = (select auth.uid()));
grant select on public.requests to authenticated;

-- usage_ledger: a row is visible to its buyer and to the host that served it.
-- Counterparty identity columns are not granted, so hosts never learn who the buyer was.
drop policy if exists usage_party_select on public.usage_ledger;
create policy usage_party_select on public.usage_ledger for select to authenticated
  using (buyer_user_id = (select auth.uid()) or host_user_id = (select auth.uid()));
grant select (id, request_id, kind, status, model, node_id, partial, prompt_tokens, completion_tokens,
              cost_microcents, payout_microcents, duration_ms, tps, created_at)
  on public.usage_ledger to authenticated;

-- ─── Dashboard aggregates (security_invoker: the caller's RLS applies) ───────
-- Per-node totals for the signed-in host. Filtering on node ownership (not host_user_id)
-- keeps the view inside the column grants above.
create or replace view public.host_node_stats with (security_invoker = on) as
select
  n.id                                                                    as node_id,
  count(l.id) filter (where l.kind = 'inference')                         as jobs,
  coalesce(sum(l.prompt_tokens) filter (where l.kind = 'inference'), 0)     as prompt_tokens,
  coalesce(sum(l.completion_tokens) filter (where l.kind = 'inference'), 0) as completion_tokens,
  coalesce(sum(l.payout_microcents), 0)                                   as payout_microcents,
  max(l.created_at)                                                       as last_job_at
from public.nodes n
left join public.usage_ledger l on l.node_id = n.id
group by n.id;
revoke all on public.host_node_stats from anon;
grant select on public.host_node_stats to authenticated;
